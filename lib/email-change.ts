// 수신 이메일 변경 인증 (서버 전용 — SUPABASE_SERVICE_KEY 사용).
// 새 주소로 인증 메일을 보내고, 그 메일의 링크를 확인해야 settings.email이 바뀐다.
// 횟수 제한·링크 사용 처리는 DB 함수가 한 번에 한다(sql/email_abuse_guard.sql).
// ★ 토큰 원문은 저장하거나 로그에 남기지 않는다. DB에는 SHA-256 해시만 둔다.
import { createHash, randomBytes } from 'crypto'
import { createClient, type SupabaseClient, type User } from '@supabase/supabase-js'
import { sendEmailVerifyEmail } from './mailer'

// 화면에 남은 시간으로 표시된다. 텔레그램 연결 코드와 같은 10분.
const LINK_VALID_MINUTES = 10
const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/

function serviceClient(): SupabaseClient {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_KEY!)
}

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')

// 앞뒤 공백을 떼고 형식을 확인한다. 올바르지 않으면 null.
export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const email = value.trim()
  return email.length <= 254 && EMAIL_RE.test(email) ? email : null
}

async function cancelPending(client: SupabaseClient, userId: string): Promise<boolean> {
  const { error } = await client
    .from('email_change_requests')
    .update({ canceled_at: new Date().toISOString() })
    .eq('user_id', userId)
    .is('confirmed_at', null)
    .is('canceled_at', null)
  if (error) console.error('[email-change] 대기 요청 취소 실패:', userId, error.message)
  return !error
}

export type EmailChangeResult =
  | { ok: true; state: 'changed'; email: string }
  | { ok: true; state: 'pending'; email: string; secondsLeft: number }
  | { ok: false; error: 'cooldown' | 'daily_limit' | 'recipient_limit'; retryAfter: number }
  | { ok: false; error: 'send_failed' | 'server_error' }

export async function requestEmailChange(
  user: Pick<User, 'id' | 'identities'>,
  email: string,
): Promise<EmailChangeResult> {
  const client = serviceClient()
  const { data: settings, error: settingsError } = await client
    .from('settings')
    .select('email, locale')
    .eq('user_id', user.id)
    .maybeSingle()
  if (settingsError || !settings) {
    console.error('[email-change] 설정 조회 실패:', user.id, settingsError?.message ?? '행 없음')
    return { ok: false, error: 'server_error' }
  }

  // 이미 쓰는 주소이거나 로그인한 Google 계정의 이메일이면 인증 없이 처리한다.
  // (이메일·비밀번호 로그인의 주소는 확인을 거치지 않았을 수 있어 제외한다)
  const isLoginEmail = (user.identities ?? []).some(i =>
    i.provider === 'google' && String(i.identity_data?.email ?? '').toLowerCase() === email.toLowerCase())
  if (settings.email === email || isLoginEmail) {
    if (!(await cancelPending(client, user.id))) return { ok: false, error: 'server_error' }
    if (settings.email !== email) {
      const { error } = await client.from('settings').update({ email }).eq('user_id', user.id)
      if (error) {
        console.error('[email-change] 주소 변경 실패:', user.id, error.message)
        return { ok: false, error: 'server_error' }
      }
    }
    return { ok: true, state: 'changed', email }
  }

  const token = randomBytes(32).toString('base64url')
  const tokenHash = hashToken(token)
  const { data, error } = await client.rpc('request_email_change', {
    p_user_id: user.id,
    p_email: email,
    p_token_hash: tokenHash,
    p_ttl_minutes: LINK_VALID_MINUTES,
  })
  if (error) {
    console.error('[email-change] 인증 요청 기록 실패:', user.id, error.message)
    return { ok: false, error: 'server_error' }
  }
  const result = data as { ok: boolean; error?: 'cooldown' | 'daily_limit' | 'recipient_limit'; retry_after?: number }
  if (!result.ok) {
    return { ok: false, error: result.error ?? 'daily_limit', retryAfter: result.retry_after ?? 60 }
  }

  const appUrl = (process.env.NEXT_PUBLIC_APP_URL || 'https://dailyvideodigest.com').replace(/\/+$/, '')
  try {
    await sendEmailVerifyEmail(email, `${appUrl}/verify-email?t=${token}`, LINK_VALID_MINUTES, settings.locale ?? 'ko', user.id)
  } catch (e) {
    console.error('[email-change] 인증 메일 발송 실패:', user.id, e instanceof Error ? e.message : e)
    // 받지 못한 링크를 대기로 두지 않는다. 횟수에는 포함된다(실패를 이용한 반복 요청 방지).
    await cancelPending(client, user.id)
    return { ok: false, error: 'send_failed' }
  }
  return { ok: true, state: 'pending', email, secondsLeft: LINK_VALID_MINUTES * 60 }
}

// 남은 시간은 초로 준다(기기 시계가 틀려도 화면 표시가 맞도록).
export async function getPendingEmailChange(userId: string): Promise<{ email: string; secondsLeft: number } | null> {
  const { data, error } = await serviceClient()
    .from('email_change_requests')
    .select('new_email, expires_at')
    .eq('user_id', userId)
    .is('confirmed_at', null)
    .is('canceled_at', null)
    .gt('expires_at', new Date().toISOString())
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) console.error('[email-change] 대기 요청 조회 실패:', userId, error.message)
  if (!data) return null
  const secondsLeft = Math.ceil((new Date(data.expires_at).getTime() - Date.now()) / 1000)
  return secondsLeft > 0 ? { email: data.new_email, secondsLeft } : null
}

export function cancelEmailChange(userId: string): Promise<boolean> {
  return cancelPending(serviceClient(), userId)
}

export type EmailConfirmResult = { status: 'ok'; email: string } | { status: 'invalid' | 'expired' | 'error' }

export async function confirmEmailChange(token: unknown): Promise<EmailConfirmResult> {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return { status: 'invalid' }
  const { data, error } = await serviceClient().rpc('confirm_email_change', { p_token_hash: hashToken(token) })
  if (error) {
    console.error('[email-change] 인증 확인 실패:', error.message)
    return { status: 'error' }
  }
  return data as EmailConfirmResult
}
