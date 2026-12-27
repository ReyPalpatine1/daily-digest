// 외부 API 비용 상한 (서버 전용 — SUPABASE_SERVICE_KEY 사용).
// 호출하기 "전에" DB에서 사용량을 선점하고, 호출 뒤 실제 사용량으로 맞춘다. 동시 요청에서도 상한을 넘지 않는다.
// 상한에 닿으면 그 유료 호출만 멈춘다. 이미 만든 요약의 조회와 발송은 계속된다.
//
// 런타임 변수(비우면 기본값, 0이면 그 API를 쓰지 않음):
//   GEMINI_DAILY_BUDGET_USD / GEMINI_MONTHLY_BUDGET_USD
//   TRANSCRIPTAPI_DAILY_LIMIT / TRANSCRIPTAPI_MONTHLY_LIMIT
//   SUPADATA_DAILY_LIMIT / SUPADATA_MONTHLY_LIMIT
//   YOUTUBE_DAILY_LIMIT (할당량은 미국 태평양 시간 자정에 초기화된다)
// 상한만 끄기(집계와 알림은 유지): API_BUDGET_DISABLED=1
// 집계 DB에 문제가 있으면 호출을 막지 않는다.
import { randomUUID } from 'crypto'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { logApiUsage, SYSTEM_USER_ID, type ApiService } from './api-usage'

let _supabase: SupabaseClient | null = null
function getSupabase(): SupabaseClient {
  if (!_supabase) {
    _supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_KEY!)
  }
  return _supabase
}

const MICRO = 1_000_000 // gemini 집계 단위: 100만분의 1달러

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name]?.trim()
  if (!raw) return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

function limitsOf(service: ApiService): { day: number; month: number | null } {
  switch (service) {
    case 'gemini':
      return {
        day: Math.round(envNumber('GEMINI_DAILY_BUDGET_USD', 0.5) * MICRO),
        month: Math.round(envNumber('GEMINI_MONTHLY_BUDGET_USD', 8) * MICRO),
      }
    case 'transcriptapi':
      return { day: Math.floor(envNumber('TRANSCRIPTAPI_DAILY_LIMIT', 50)), month: Math.floor(envNumber('TRANSCRIPTAPI_MONTHLY_LIMIT', 900)) }
    case 'supadata':
      return { day: Math.floor(envNumber('SUPADATA_DAILY_LIMIT', 10)), month: Math.floor(envNumber('SUPADATA_MONTHLY_LIMIT', 90)) }
    case 'youtube':
      return { day: Math.floor(envNumber('YOUTUBE_DAILY_LIMIT', 9000)), month: null }
  }
}

export function apiBudgetDailyLimit(service: ApiService): number {
  return limitsOf(service).day
}

// 100만 토큰당 달러(= 토큰당 100만분의 1달러). 출력에는 생각(thinking) 토큰이 포함된다.
const GEMINI_PRICES: Record<string, { input: number; output: number }> = {
  'gemini-3.1-flash-lite': { input: 0.25, output: 1.5 },
  'gemini-2.5-flash': { input: 0.3, output: 2.5 },
}
const GEMINI_DEFAULT_PRICE = { input: 0.3, output: 2.5 }

export function geminiCost(model: string, inputTokens: number, outputTokens: number): number {
  const price = GEMINI_PRICES[model] ?? GEMINI_DEFAULT_PRICE
  return Math.ceil(inputTokens * price.input + outputTokens * price.output)
}

export type Reservation = { service: ApiService; day: string | null; amount: number }

// 사용량을 선점한다. 상한이면 null.
//   share: 상한의 이 비율까지만 허용(덜 급한 작업을 먼저 멈춘다). force: 막지 않고 세기만 한다.
export async function reserveApiBudget(
  service: ApiService, amount = 1, opts?: { share?: number; force?: boolean }
): Promise<Reservation | null> {
  const { day, month } = limitsOf(service)
  const open = opts?.force === true || process.env.API_BUDGET_DISABLED === '1'
  try {
    const { data, error } = await getSupabase().rpc('reserve_api_budget', {
      p_service: service,
      p_amount: amount,
      p_day_limit: open ? null : Math.floor(day * (opts?.share ?? 1)),
      p_month_limit: open ? null : month,
      ...(service === 'youtube' ? { p_time_zone: 'America/Los_Angeles' } : {}),
    })
    if (error) throw new Error(error.message)
    if (typeof data === 'string' && data) return { service, day: data, amount }
  } catch (e) {
    console.error(`[api-budget] 사용량 선점 실패(호출은 진행): ${service}`, e instanceof Error ? e.message : e)
    return { service, day: null, amount }
  }
  console.warn(`[api-budget] 상한 도달 → 호출 안 함: ${service}`)
  return null
}

// 선점한 양을 실제 사용량으로 맞춘다. 과금되지 않은 호출이면 actual = 0.
export async function settleApiBudget(reservation: Reservation, actual: number): Promise<void> {
  const delta = actual - reservation.amount
  if (!reservation.day || delta === 0) return
  try {
    const { error } = await getSupabase().rpc('settle_api_budget', {
      p_service: reservation.service, p_day: reservation.day, p_delta: delta,
    })
    if (error) throw new Error(error.message)
  } catch (e) {
    console.error('[api-budget] 사용량 정산 실패:', e instanceof Error ? e.message : e)
  }
}

// 수집처럼 YouTube를 여러 번 부르는 작업용. 20회씩 묶어 선점해 DB 왕복을 줄인다.
// 끝나면 finish()로 남은 몫을 돌려주고 실제 호출 수를 기록한다.
const YOUTUBE_BLOCK = 20
export class YoutubeMeter {
  private left = 0
  private used = 0
  private blocks: Reservation[] = []
  private exhausted = false
  constructor(private readonly share = 1) {}

  async take(units: number, opts?: { force?: boolean }): Promise<boolean> {
    if (this.left < units && !(this.exhausted && !opts?.force)) {
      const block = await reserveApiBudget('youtube', Math.max(units, YOUTUBE_BLOCK), { share: this.share, force: opts?.force })
      if (block) {
        this.blocks.push(block)
        this.left += block.amount
      } else {
        this.exhausted = true
      }
    }
    if (this.left < units) return false
    this.left -= units
    this.used += units
    return true
  }

  async finish(): Promise<void> {
    for (const block of this.blocks.splice(0).reverse()) {
      const refund = Math.min(this.left, block.amount)
      this.left -= refund
      await settleApiBudget(block, block.amount - refund)
    }
    const used = this.used
    this.used = 0
    if (used > 0) await logApiUsage(SYSTEM_USER_ID, 'youtube', 0, 0, used)
  }
}

// ── 같은 영상의 중복 요약 방지 ─────────────────────────────────
// 요약 1건의 최대 소요(자막 30초 + 설명 16초 + Gemini 재시도)보다 길게 잡는다. 작업이 죽으면 이 시간 뒤 풀린다.
const SUMMARY_LOCK_SECONDS = 240

export type SummaryJob =
  | { state: 'busy' | 'done' }
  | { state: 'ok'; token: string | null; transcript: string | null }

export async function claimSummaryJob(videoId: string, locale: string): Promise<SummaryJob> {
  const token = randomUUID()
  try {
    const { data, error } = await getSupabase().rpc('claim_summary_job', {
      p_video_id: videoId, p_locale: locale, p_token: token, p_seconds: SUMMARY_LOCK_SECONDS,
    })
    if (error) throw new Error(error.message)
    if (data?.state === 'busy' || data?.state === 'done') return { state: data.state }
    return { state: 'ok', token, transcript: typeof data?.transcript === 'string' ? data.transcript : null }
  } catch (e) {
    console.error('[api-budget] 요약 선점 실패(요약은 진행):', e instanceof Error ? e.message : e)
    return { state: 'ok', token: null, transcript: null }
  }
}

// transcript를 넘기면 다음 시도에 다시 쓰도록 남긴다.
export async function finishSummaryJob(videoId: string, locale: string, token: string | null, transcript: string | null): Promise<void> {
  if (!token) return
  try {
    const { error } = await getSupabase().rpc('finish_summary_job', {
      p_video_id: videoId, p_locale: locale, p_token: token, p_transcript: transcript,
    })
    if (error) throw new Error(error.message)
  } catch (e) {
    console.error('[api-budget] 요약 선점 해제 실패:', e instanceof Error ? e.message : e)
  }
}

// ── 상한 도달 알림 ─────────────────────────────────────────────
export type ApiBudgetAlert = {
  service: ApiService; period: string; monthly: boolean; level: 50 | 80 | 100; used: number; limit: number; blocked: number
}

// 최근 기간의 사용량이 50%·80%·100%에 처음 닿았으면 알릴 내용을 돌려준다(기간·단계마다 한 번).
export async function claimApiBudgetAlerts(): Promise<ApiBudgetAlert[]> {
  const supabase = getSupabase()
  const since = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString()
  const { data, error } = await supabase
    .from('api_budget_usage')
    .select('service, period, used, blocked, alerted_level')
    .gte('updated_at', since)
  if (error) {
    console.error('[api-budget] 사용량 조회 실패:', error.message)
    return []
  }
  const alerts: ApiBudgetAlert[] = []
  for (const row of data ?? []) {
    const service = row.service as ApiService
    const monthly = row.period.length === 7
    const limits = limitsOf(service)
    const limit = monthly ? limits.month : limits.day
    if (!limit) continue
    const ratio = row.used / limit
    const level = row.blocked > 0 || ratio >= 1 ? 100 : ratio >= 0.8 ? 80 : ratio >= 0.5 ? 50 : 0
    if (level === 0 || row.alerted_level >= level) continue
    const { data: claimed, error: claimError } = await supabase
      .from('api_budget_usage')
      .update({ alerted_level: level })
      .eq('service', service).eq('period', row.period).lt('alerted_level', level)
      .select('service')
    if (claimError) console.error('[api-budget] 알림 선점 실패:', claimError.message)
    else if (claimed?.length) alerts.push({ service, period: row.period, monthly, level, used: row.used, limit, blocked: row.blocked })
  }
  return alerts
}

// 지난 기록 정리 — 사용량 400일, 남겨 둔 자막 3일(요약 대상 기간이 이틀이라 그 뒤엔 쓰이지 않는다). 하루 한 번.
export async function cleanupApiBudgetRecords(): Promise<void> {
  const supabase = getSupabase()
  const ago = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()
  const [usage, jobs] = await Promise.all([
    supabase.from('api_budget_usage').delete().lt('updated_at', ago(400)),
    supabase.from('summary_jobs').delete().lt('updated_at', ago(3)),
  ])
  if (usage.error) console.error('[api-budget] 사용량 정리 실패:', usage.error.message)
  if (jobs.error) console.error('[api-budget] 요약 작업 정리 실패:', jobs.error.message)
}
