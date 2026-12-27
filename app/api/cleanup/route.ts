import { NextResponse } from 'next/server'
import { isCronRequest } from '@/lib/route-auth'
import { runDailyCleanup } from '@/lib/daily-cleanup'

export const maxDuration = 60

// 보관 기간이 지난 개인정보와 기록 정리 — worker.ts의 예약 작업이 새벽(KST 4시대)에 부른다.
export async function GET(req: Request) {
  if (!isCronRequest(req)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  return NextResponse.json({ ran: await runDailyCleanup() })
}
