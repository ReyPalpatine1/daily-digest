// 요청 제한 (서버 전용 — SUPABASE_SERVICE_KEY 사용). 횟수는 DB에서 세므로 서버 인스턴스가 여러 개여도 정확하다.
// 회원 기능은 회원 ID로, 로그인 없는 기능은 IP의 HMAC으로 센다(원본 IP는 저장하지 않는다).
// 예약 작업·결제 승인과 웹훅·텔레그램 웹훅·로그인 콜백, 광고 수신 거부에는 쓰지 않는다.
// 끄기: 런타임 변수 RATE_LIMIT_DISABLED=1
import { createHmac } from 'crypto'
import { NextResponse } from 'next/server'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'

const RULES = {
  channel_add: { limit: 10, windowSeconds: 60 },
  channel_resolve: { limit: 30, windowSeconds: 60 },
  share_create: { limit: 10, windowSeconds: 60 },
  feedback: { limit: 5, windowSeconds: 60 * 60 },
  billing_order: { limit: 10, windowSeconds: 10 * 60 },
  telegram_link: { limit: 10, windowSeconds: 60 },
  ad_consent_on: { limit: 10, windowSeconds: 60 },
  login_failed: { limit: 10, windowSeconds: 60 * 60 },
  share_report: { limit: 5, windowSeconds: 60 * 60 },
} as const

export type RateLimitRule = keyof typeof RULES

let _supabase: SupabaseClient | null = null
function getSupabase(): SupabaseClient {
  if (!_supabase) {
    _supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_KEY!)
  }
  return _supabase
}

// IPv6는 한 사용자가 /64 대역 전체를 쓸 수 있으므로 앞 64비트로 묶는다.
export function ipBucket(ip: string): string {
  if (!ip.includes(':')) return ip
  const [head, tail] = ip.toLowerCase().split('::')
  const groups = head ? head.split(':') : []
  if (tail !== undefined) {
    const rest = tail ? tail.split(':').length : 0
    while (groups.length + rest < 8) groups.push('0')
  }
  return groups.slice(0, 4).map(g => g.replace(/^0+(?=.)/, '')).join(':')
}

// 로그인 없는 요청의 제한 대상. 서버 비밀키 없이는 IP로 되돌릴 수 없다.
export function ipSubject(ip: string): string {
  return createHmac('sha256', process.env.SUPABASE_SERVICE_KEY!).update(`rate-limit:${ipBucket(ip)}`).digest('hex')
}

// 허용이면 null, 제한을 넘었으면 429 응답(Retry-After 포함). 횟수를 세지 못하면 허용한다(정상 이용 보호).
export async function rateLimited(rule: RateLimitRule, subject: string): Promise<NextResponse | null> {
  if (process.env.RATE_LIMIT_DISABLED === '1') return null
  const { limit, windowSeconds } = RULES[rule]
  let retryAfter: number
  try {
    const { data, error } = await getSupabase().rpc('consume_rate_limit', {
      p_key: `${rule}:${subject}`, p_limit: limit, p_window_seconds: windowSeconds,
    })
    if (error) throw new Error(error.message)
    retryAfter = Number(data)
  } catch (e) {
    console.error(`[rate-limit] 횟수 확인 실패(허용): ${rule}`, e instanceof Error ? e.message : e)
    return null
  }
  if (!(retryAfter > 0)) return null
  console.warn(`[rate-limit] 제한 초과: ${rule}`)
  return NextResponse.json({ error: 'rate_limited', retryAfter }, { status: 429, headers: { 'Retry-After': String(retryAfter) } })
}

// 지난 기록 정리. 하루 한 번 호출한다.
export async function cleanupRateLimits(): Promise<void> {
  const { error } = await getSupabase().from('rate_limits').delete().lt('expires_at', new Date().toISOString())
  if (error) console.error('[rate-limit] 기록 정리 실패:', error.message)
}
