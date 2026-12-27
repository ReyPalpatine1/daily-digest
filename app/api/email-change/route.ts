import { NextResponse } from 'next/server'
import { getAuthedUser } from '@/lib/route-auth'
import { cancelEmailChange, getPendingEmailChange, normalizeEmail, requestEmailChange } from '@/lib/email-change'

// 수신 이메일 변경 (로그인 필수). 실제 변경은 새 주소로 보낸 링크를 확인할 때 이뤄진다(./confirm).
// - GET: 인증을 기다리는 새 주소와 링크의 남은 시간 { pending: { email, secondsLeft } | null }
// - POST { email }: 인증 메일 발송 { state: 'pending', secondsLeft } 또는, 로그인 계정의 이메일이면 바로 변경 { state: 'changed' }
//   제한 초과는 429 + Retry-After.
// - DELETE: 대기 중인 변경 취소
const unauthorized = () => NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

export async function GET() {
  const user = await getAuthedUser()
  if (!user) return unauthorized()
  return NextResponse.json({ pending: await getPendingEmailChange(user.id) })
}

export async function POST(req: Request) {
  const user = await getAuthedUser()
  if (!user) return unauthorized()

  const body = await req.json().catch(() => null) as { email?: unknown } | null
  const email = normalizeEmail(body?.email)
  if (!email) return NextResponse.json({ error: 'invalid_email' }, { status: 400 })

  const result = await requestEmailChange(user, email)
  if (result.ok) {
    const { ok, ...rest } = result
    return NextResponse.json({ success: ok, ...rest })
  }
  if ('retryAfter' in result) {
    return NextResponse.json(
      { error: result.error, retryAfter: result.retryAfter },
      { status: 429, headers: { 'Retry-After': String(result.retryAfter) } },
    )
  }
  return NextResponse.json({ error: result.error }, { status: result.error === 'send_failed' ? 502 : 500 })
}

export async function DELETE() {
  const user = await getAuthedUser()
  if (!user) return unauthorized()
  if (!(await cancelEmailChange(user.id))) return NextResponse.json({ error: 'server_error' }, { status: 500 })
  return NextResponse.json({ success: true })
}
