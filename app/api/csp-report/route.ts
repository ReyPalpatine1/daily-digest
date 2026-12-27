// CSP Report-Only 위반 보고 수신 — 정책을 실제로 켜기 전에 막힐 출처를 찾기 위한 용도다.
// 규칙 이름과 차단된 출처(호스트)만 로그로 남긴다. 전체 주소에는 토큰이 들어 있을 수 있어 남기지 않는다.
// Cloudflare Workers 로그에서 "[csp]"로 검색한다.
const MAX_BODY = 8_192

function originOf(value: unknown): string {
  if (typeof value !== 'string' || !value) return '-'
  try {
    const url = new URL(value)
    return url.host || url.protocol
  } catch {
    return value.replace(/[^\w-]/g, '').slice(0, 30) // inline, eval, data 등
  }
}

export async function POST(req: Request) {
  try {
    const text = await req.text()
    if (text.length <= MAX_BODY) {
      const report = JSON.parse(text)?.['csp-report']
      const directive = String(report?.['effective-directive'] ?? report?.['violated-directive'] ?? '').split(' ')[0].replace(/[^\w-]/g, '').slice(0, 40)
      if (directive) console.warn(`[csp] ${directive} ${originOf(report['blocked-uri'])}`)
    }
  } catch { /* 형식이 다른 보고는 버린다 */ }
  return new Response(null, { status: 204 })
}
