// 이상 행동 감지 (서버 전용 — SUPABASE_SERVICE_KEY 사용). /api/cron(15분마다)에서 실행한다.
// 횟수만 보고 판단하며, 회원 정보·IP·토큰은 읽거나 알림에 넣지 않는다.
// 같은 경고는 6시간에 한 번만 보낸다. 끄기: 런타임 변수 SECURITY_WATCH_DISABLED=1
// ※ 결제 상태 불일치는 lib/billing-renew.ts의 대조가 건마다 이미 알리므로 여기서 다시 보지 않는다.
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { sendAdminSecurityAlert } from './admin-alert'
import { apiBudgetDailyLimit } from './api-budget'
import type { ApiService } from './api-usage'
import { dateKey } from './time'

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS
const COOLDOWN_SECONDS = 6 * 60 * 60

// 15분 동안 이만큼이면 알린다.
const HTTP_BURST = 100
const LOGIN_FAILED_BURST = 20
// 1시간 기준
const ADMIN_DENIED_HOURLY = 10
const ADMIN_PLAN_CHANGE_HOURLY = 10
const SIGNUP_HOURLY = 20
const SIGNUP_RATIO = 5
// 하루 기준: 지난 7일 평균의 몇 배이고, 최소 이만큼일 때
const DAILY_RATIO = 3
const EMAIL_MIN = 100
const API_MIN_SHARE = 0.3

let _supabase: SupabaseClient | null = null
function getSupabase(): SupabaseClient {
  if (!_supabase) {
    _supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_KEY!)
  }
  return _supabase
}

export type SecurityMetric = 'login_failed' | 'admin_set_plan'

export async function bumpSecurityCounter(metric: SecurityMetric): Promise<void> {
  try {
    const { error } = await getSupabase().rpc('bump_security_counters', { p_counts: { [metric]: 1 } })
    if (error) throw new Error(error.message)
  } catch (e) {
    console.error('[security-watch] 집계 실패:', e instanceof Error ? e.message : e)
  }
}

type Finding = { key: string; headline: string; lines: string[] }

async function counterFindings(now: number): Promise<Finding[]> {
  const { data, error } = await getSupabase()
    .from('security_counters')
    .select('metric, bucket, count')
    .gte('bucket', new Date(now - 75 * 60 * 1000).toISOString())
  if (error) throw new Error(error.message)

  const peak: Record<string, number> = {}   // 최근 30분 안의 15분 구간 최댓값
  const hourly: Record<string, number> = {} // 최근 1시간 남짓의 합
  for (const row of data ?? []) {
    hourly[row.metric] = (hourly[row.metric] ?? 0) + row.count
    if (new Date(row.bucket).getTime() >= now - 45 * 60 * 1000) peak[row.metric] = Math.max(peak[row.metric] ?? 0, row.count)
  }

  const findings: Finding[] = []
  const meaning: Record<string, string> = {
    401: '로그인하지 않은 요청이 계속 들어오고 있습니다. 예약 작업의 비밀값이 어긋났을 때도 늘어납니다.',
    403: '권한이 없는 기능을 반복해서 부르고 있습니다.',
    429: '요청 횟수 제한에 계속 걸리고 있습니다.',
  }
  for (const status of ['401', '403', '429']) {
    const n = peak[`http_${status}`] ?? 0
    if (n >= HTTP_BURST) findings.push({ key: `http_${status}`, headline: `거절된 요청(HTTP ${status})이 급증했습니다`, lines: [`15분 동안 ${n}건 (기준 ${HTTP_BURST}건)`, meaning[status]] })
  }
  const login = peak.login_failed ?? 0
  if (login >= LOGIN_FAILED_BURST) findings.push({ key: 'login_failed', headline: '로그인 실패가 급증했습니다', lines: [`15분 동안 ${login}건 (기준 ${LOGIN_FAILED_BURST}건)`] })
  const denied = hourly.admin_denied ?? 0
  if (denied >= ADMIN_DENIED_HOURLY) findings.push({ key: 'admin_denied', headline: '관리자 기능에 권한 없는 접근이 반복됩니다', lines: [`최근 1시간 ${denied}건 (기준 ${ADMIN_DENIED_HOURLY}건). 모두 차단했습니다.`] })
  const plan = hourly.admin_set_plan ?? 0
  if (plan >= ADMIN_PLAN_CHANGE_HOURLY) findings.push({ key: 'admin_set_plan', headline: '관리자 권한의 플랜 변경이 많습니다', lines: [`최근 1시간 ${plan}건 (기준 ${ADMIN_PLAN_CHANGE_HOURLY}건)`, '직접 하신 일이 아니면 관리자 계정의 비밀번호를 바꾸고 모든 기기에서 로그아웃해 주세요.'] })
  return findings
}

async function signupFindings(now: number): Promise<Finding[]> {
  const count = async (from: number, to: number) => {
    const { count: n, error } = await getSupabase()
      .from('profiles')
      .select('id', { count: 'exact', head: true })
      .gte('created_at', new Date(from).toISOString())
      .lt('created_at', new Date(to).toISOString())
    if (error) throw new Error(error.message)
    return n ?? 0
  }
  const recent = await count(now - HOUR_MS, now)
  if (recent < SIGNUP_HOURLY) return []
  const usual = (await count(now - HOUR_MS - 7 * DAY_MS, now - HOUR_MS)) / (7 * 24)
  if (recent < usual * SIGNUP_RATIO) return []
  return [{ key: 'signup', headline: '회원가입이 급증했습니다', lines: [`최근 1시간 ${recent}명 (평소 1시간 평균 ${usual.toFixed(1)}명)`] }]
}

// 오늘 값이 지난 7일 평균의 DAILY_RATIO배 이상인지. 지난 기록이 3일 미만이면 비교하지 않는다.
function surged(today: number, past: number[]): number | null {
  if (past.length < 3) return null
  const average = past.reduce((a, b) => a + b, 0) / past.length
  return today >= average * DAILY_RATIO ? average : null
}

async function emailFindings(now: number): Promise<Finding[]> {
  const today = dateKey(new Date(now))
  const { data, error } = await getSupabase()
    .from('email_send_daily').select('day, total').order('day', { ascending: false }).limit(8)
  if (error) throw new Error(error.message)
  const total = data?.find(r => r.day === today)?.total ?? 0
  if (total < EMAIL_MIN) return []
  const average = surged(total, (data ?? []).filter(r => r.day < today).map(r => r.total))
  if (average === null) return []
  return [{ key: 'email', headline: '메일 발송량이 급증했습니다', lines: [`오늘 ${total}통 (지난 7일 평균 ${Math.round(average)}통)`] }]
}

async function apiFindings(now: number): Promise<Finding[]> {
  const { data, error } = await getSupabase()
    .from('api_budget_usage').select('service, period, used')
    .gte('updated_at', new Date(now - 9 * DAY_MS).toISOString())
  if (error) throw new Error(error.message)
  const names: Record<ApiService, string> = { gemini: 'Gemini', transcriptapi: 'TranscriptAPI', supadata: 'Supadata', youtube: 'YouTube' }
  const findings: Finding[] = []
  for (const service of Object.keys(names) as ApiService[]) {
    const rows = (data ?? []).filter(r => r.service === service && r.period.length === 10).sort((a, b) => (a.period < b.period ? 1 : -1))
    const today = dateKey(new Date(now), service === 'youtube' ? 'America/Los_Angeles' : 'Asia/Seoul')
    const used = rows.find(r => r.period === today)?.used ?? 0
    const limit = apiBudgetDailyLimit(service)
    if (!limit || used < limit * API_MIN_SHARE) continue
    const average = surged(used, rows.filter(r => r.period < today).slice(0, 7).map(r => r.used))
    if (average === null) continue
    findings.push({ key: `api_${service}`, headline: `${names[service]} 사용량이 급증했습니다`, lines: [`오늘 하루 상한의 ${Math.round((used / limit) * 100)}% 사용 (지난 7일 평균 ${Math.round((average / limit) * 100)}%)`] })
  }
  return findings
}

export async function runSecurityWatch(now = Date.now()): Promise<void> {
  if (process.env.SECURITY_WATCH_DISABLED === '1') return
  const results = await Promise.allSettled([counterFindings(now), signupFindings(now), emailFindings(now), apiFindings(now)])
  for (const result of results) {
    if (result.status === 'rejected') {
      console.error('[security-watch] 확인 실패:', result.reason instanceof Error ? result.reason.message : result.reason)
      continue
    }
    for (const f of result.value) {
      const { data: claimed, error } = await getSupabase().rpc('claim_security_alert', { p_key: f.key, p_seconds: COOLDOWN_SECONDS })
      if (error) console.error('[security-watch] 알림 선점 실패(발송 생략):', error.message)
      else if (claimed === true) await sendAdminSecurityAlert(f.headline, f.lines)
    }
  }
}

// 지난 집계 정리(30일). 하루 한 번 호출한다.
export async function cleanupSecurityCounters(): Promise<void> {
  const { error } = await getSupabase().from('security_counters').delete().lt('bucket', new Date(Date.now() - 30 * DAY_MS).toISOString())
  if (error) console.error('[security-watch] 집계 정리 실패:', error.message)
}
