import { bumpSecurityCounter } from '@/lib/security-watch'
import { ipSubject, rateLimited } from '@/lib/rate-limit'
import { resolveClientIp } from '@/lib/visit-guard'

// 로그인 실패 횟수만 센다(이상 행동 감지용). 본문을 받지 않으며 누가 실패했는지 저장하지 않는다.
// 한 IP가 숫자를 부풀리지 못하도록 요청 제한을 건다.
export async function POST(req: Request) {
  const limited = await rateLimited('login_failed', ipSubject(resolveClientIp(req)))
  if (limited) return limited
  await bumpSecurityCounter('login_failed')
  return new Response(null, { status: 204 })
}
