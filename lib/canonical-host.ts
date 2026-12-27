// workers.dev 주소(백업 주소·옛 버전 주소)로 들어온 요청을 정식 주소로 보낸다.
// workers.dev에는 dailyvideodigest.com에 건 Cloudflare 보안 규칙(WAF·속도 제한)이 적용되지 않기 때문이다.
// 외부에 등록돼 있을 수 있는 웹훅과 예약 작업의 내부 호출은 옮기면 인증 헤더가 빠지므로 그대로 처리한다.
const PASS_THROUGH = ['/api/telegram/webhook', '/api/billing/webhook', '/api/collect', '/api/cron', '/api/digest', '/api/breaking']

// 옮겨야 하면 새 주소, 아니면 null.
export function canonicalRedirect(requestUrl: string, baseUrl: string): string | null {
  const url = new URL(requestUrl)
  if (!url.hostname.endsWith('.workers.dev')) return null
  if (PASS_THROUGH.some(p => url.pathname.startsWith(p))) return null
  return `${baseUrl}${url.pathname}${url.search}`
}
