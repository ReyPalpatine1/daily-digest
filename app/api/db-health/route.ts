import { NextResponse } from 'next/server'
import { isCronRequest } from '@/lib/route-auth'
import { runDbHealthCheck } from '@/lib/db-health'

export const maxDuration = 60

// DB 연결 확인 — worker.ts의 예약 작업이 15분마다 가장 먼저 부른다. 문제가 있으면 관리자에게 알린다.
export async function GET(req: Request) {
  if (!isCronRequest(req)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  return NextResponse.json({ db: await runDbHealthCheck() })
}
