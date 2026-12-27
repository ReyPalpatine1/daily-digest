import { NextResponse } from 'next/server'
import { getAuthedUser, isAdminUser } from '@/lib/route-auth'

// 로그인한 사람이 관리자인지 — 화면에서 관리자 메뉴를 보여줄지 정하는 용도다.
// 실제 권한은 각 관리자 API가 따로 확인한다.
export async function GET() {
  const user = await getAuthedUser()
  return NextResponse.json({ isAdmin: user ? isAdminUser(user) : false }, { headers: { 'Cache-Control': 'no-store' } })
}
