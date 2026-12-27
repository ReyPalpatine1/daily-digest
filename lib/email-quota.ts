// 서비스 전체 하루(한국 날짜) 메일 발송량 집계와 상한 (서버 전용 — SUPABASE_SERVICE_KEY 사용).
// 모든 메일은 lib/mailer.ts의 sendViaCloudflare를 지나며, 거기서 보내기 직전에 1통을 선점한다.
// 상한은 환경변수 EMAIL_DAILY_LIMIT(통 수, 기본 500). 상한에 가까워지면 덜 중요한 메일부터 멈춘다.
//   - 인증·환영·미리보기·관리자 수동 실행: 상한의 70%까지
//   - 속보 알림: 90%까지
//   - 정기 요약 메일: 100%까지(못 보낸 메일은 다음 예약 작업에서 다시 시도한다)
//   - 필수 통지(결제·이용 기간·광고 동의 처리 결과)와 관리자 알림: 막지 않고 세기만 한다
// 집계 DB에 문제가 있으면 발송을 막지 않는다.
import { createClient, type SupabaseClient } from '@supabase/supabase-js'

export type EmailKind =
  | 'digest' | 'breaking' | 'error' | 'welcome' | 'preview' | 'admin'
  | 'ad_consent' | 'ad_reconfirm' | 'email_verify' | 'notice' | 'admin_alert'

const DEFAULT_DAILY_LIMIT = 500

const SHARE: Partial<Record<EmailKind, number>> = {
  email_verify: 0.7,
  welcome: 0.7,
  preview: 0.7,
  admin: 0.7,
  breaking: 0.9,
  digest: 1,
}

export class EmailDailyLimitError extends Error {
  constructor(kind: EmailKind) {
    super(`하루 메일 발송 상한 도달 (${kind})`)
    this.name = 'EmailDailyLimitError'
  }
}

let _supabase: SupabaseClient | null = null
function getSupabase(): SupabaseClient {
  if (!_supabase) {
    _supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_KEY!)
  }
  return _supabase
}

export function emailDailyLimit(): number {
  const n = Number(process.env.EMAIL_DAILY_LIMIT)
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_DAILY_LIMIT
}

// 1통을 선점한다. 집계된 날짜를 돌려주고, 집계하지 못했으면 null. 상한이면 EmailDailyLimitError.
export async function reserveEmailSend(kind: EmailKind): Promise<string | null> {
  const share = SHARE[kind]
  const max = share === undefined ? null : Math.max(1, Math.floor(emailDailyLimit() * share))
  let day: string | null
  try {
    const { data, error } = await getSupabase().rpc('reserve_email_send', { p_kind: kind, p_max: max })
    if (error) throw new Error(error.message)
    day = data as string | null
  } catch (e) {
    console.error('[email-quota] 발송량 집계 실패(발송은 진행):', e instanceof Error ? e.message : e)
    return null
  }
  if (!day) throw new EmailDailyLimitError(kind)
  return day
}

// 발송 서비스가 거절해 나가지 않은 1통을 집계에서 뺀다.
export async function releaseEmailSend(day: string | null, kind: EmailKind): Promise<void> {
  if (!day) return
  try {
    const { error } = await getSupabase().rpc('release_email_send', { p_day: day, p_kind: kind })
    if (error) throw new Error(error.message)
  } catch (e) {
    console.error('[email-quota] 발송량 되돌리기 실패:', e instanceof Error ? e.message : e)
  }
}

export type EmailVolumeAlert = { day: string; level: 80 | 100; total: number; blocked: number; limit: number }

// 오늘·어제 발송량이 상한의 80%·100%에 처음 닿았으면 알릴 내용을 돌려준다.
// 단계마다 한 번만 돌려주도록 조건부 UPDATE로 선점한다(예약 작업이 겹쳐도 한 번).
export async function claimEmailVolumeAlerts(): Promise<EmailVolumeAlert[]> {
  const limit = emailDailyLimit()
  const supabase = getSupabase()
  const { data, error } = await supabase
    .from('email_send_daily')
    .select('day, total, blocked, alerted_level')
    .order('day', { ascending: false })
    .limit(2)
  if (error) {
    console.error('[email-quota] 발송량 조회 실패:', error.message)
    return []
  }
  const alerts: EmailVolumeAlert[] = []
  for (const row of data ?? []) {
    const level = row.total >= limit ? 100 : row.total >= limit * 0.8 ? 80 : 0
    if (level === 0 || row.alerted_level >= level) continue
    const { data: claimed, error: claimError } = await supabase
      .from('email_send_daily')
      .update({ alerted_level: level })
      .eq('day', row.day)
      .lt('alerted_level', level)
      .select('day')
    if (claimError) console.error('[email-quota] 알림 선점 실패:', claimError.message)
    else if (claimed?.length) alerts.push({ day: row.day, level, total: row.total, blocked: row.blocked, limit })
  }
  return alerts
}

// 지난 기록 정리 — 인증 요청 7일, 발송량 집계 90일. 하루 한 번 호출한다.
export async function cleanupEmailGuardRecords(): Promise<void> {
  const supabase = getSupabase()
  const ago = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()
  const [requests, daily] = await Promise.all([
    supabase.from('email_change_requests').delete().lt('created_at', ago(7)),
    supabase.from('email_send_daily').delete().lt('day', ago(90).slice(0, 10)),
  ])
  if (requests.error) console.error('[email-quota] 인증 요청 정리 실패:', requests.error.message)
  if (daily.error) console.error('[email-quota] 발송량 집계 정리 실패:', daily.error.message)
}
