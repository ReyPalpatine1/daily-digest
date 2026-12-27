import { NextResponse } from 'next/server'
import { confirmEmailChange } from '@/lib/email-change'

// 수신 이메일 변경 확인 (로그인 불필요 — 새 주소의 메일을 다른 기기에서 열 수 있다). body { t }
// /verify-email 페이지의 확인 버튼만 호출한다. 메일 보안 검사기가 링크를 미리 열어도 바뀌지 않는다.
export async function POST(req: Request) {
  const body = await req.json().catch(() => null) as { t?: unknown } | null
  const result = await confirmEmailChange(body?.t)
  if (result.status === 'ok') return NextResponse.json({ success: true, email: result.email })
  if (result.status === 'error') return NextResponse.json({ error: 'server_error' }, { status: 500 })
  return NextResponse.json({ error: result.status }, { status: 400 })
}
