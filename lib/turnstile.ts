// Cloudflare Turnstile(자동 등록 방지) 서버 검증 (서버 전용).
// 런타임 변수 TURNSTILE_SITE_KEY와 TURNSTILE_SECRET_KEY가 둘 다 있을 때만 켜진다. 하나라도 지우면 꺼진다.
// ★ 토큰과 비밀키는 로그에 남기지 않는다.

const VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
const VERIFY_TIMEOUT_MS = 8000

// 화면에 넘길 사이트 키(공개값). 꺼져 있으면 null.
export function turnstileSiteKey(): string | null {
  const siteKey = process.env.TURNSTILE_SITE_KEY?.trim()
  return siteKey && process.env.TURNSTILE_SECRET_KEY?.trim() ? siteKey : null
}

// ok: 통과(또는 꺼져 있음) / failed: 토큰이 없거나 잘못됐거나 이미 쓰임 / unavailable: 검증 서버에 닿지 못함
export type TurnstileResult = 'ok' | 'failed' | 'unavailable'

// 토큰이 우리 화면(요청 호스트)에서 이 동작(action)으로 발급된 것인지까지 확인한다.
export async function verifyTurnstile(req: Request, token: unknown, action: string): Promise<TurnstileResult> {
  if (!turnstileSiteKey()) return 'ok'
  if (typeof token !== 'string' || !token || token.length > 2048) return 'failed'

  let data: { success?: boolean; hostname?: string; action?: string; 'error-codes'?: string[] }
  try {
    const res = await fetch(VERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: process.env.TURNSTILE_SECRET_KEY?.trim(), response: token }),
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
    })
    data = await res.json()
  } catch (e) {
    console.error('[turnstile] 검증 서버 호출 실패:', e instanceof Error ? e.message : e)
    return 'unavailable'
  }

  if (!data.success) {
    const codes = data['error-codes'] ?? []
    console.warn('[turnstile] 검증 실패:', codes.join(', '))
    // 비밀키 설정 오류나 Turnstile 내부 오류는 방문자 잘못이 아니다.
    return codes.some(c => c.endsWith('-input-secret') || c === 'internal-error') ? 'unavailable' : 'failed'
  }
  const host = (req.headers.get('host') ?? '').split(':')[0].toLowerCase()
  if (data.hostname?.toLowerCase() !== host || data.action !== action) {
    console.warn('[turnstile] 다른 화면에서 발급된 토큰:', data.hostname, data.action)
    return 'failed'
  }
  return 'ok'
}
