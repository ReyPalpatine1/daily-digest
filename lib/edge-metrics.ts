// 거절 응답(401·403·429) 횟수 집계 — worker.ts가 모든 API 응답에서 부른다.
// 상태 코드와 횟수만 센다. 주소·IP·회원·토큰은 저장하지 않는다.
// 공격으로 거절이 몰릴 때 DB 쓰기까지 몰리지 않도록 서버 인스턴스마다 10초에 한 번만 묶어서 보낸다.
// (마지막 묶음은 다음 거절이 있을 때 나간다. 급증을 보는 용도라 몇 건의 오차는 문제되지 않는다)
const FLUSH_INTERVAL_MS = 10_000

type MetricsEnv = { NEXT_PUBLIC_SUPABASE_URL?: string; SUPABASE_SERVICE_KEY?: string }

let pending: Record<string, number> = {}
let lastFlush = 0

export function countRejection(status: number, pathname: string): boolean {
  if ((status !== 401 && status !== 403 && status !== 429) || !pathname.startsWith('/api/')) return false
  const add = (key: string) => { pending[key] = (pending[key] ?? 0) + 1 }
  add(`http_${status}`)
  if (status !== 429 && pathname.startsWith('/api/admin/')) add('admin_denied')
  return true
}

export async function flushRejections(env: MetricsEnv, now = Date.now()): Promise<void> {
  if (now - lastFlush < FLUSH_INTERVAL_MS || !Object.keys(pending).length) return
  const url = env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = env.SUPABASE_SERVICE_KEY
  if (!url || !key) return
  lastFlush = now
  const counts = pending
  pending = {}
  try {
    const res = await fetch(`${url}/rest/v1/rpc/bump_security_counters`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: key, Authorization: `Bearer ${key}` },
      body: JSON.stringify({ p_counts: counts }),
    })
    if (!res.ok) console.error(`[edge-metrics] 집계 저장 실패: ${res.status}`)
  } catch (e) {
    console.error('[edge-metrics] 집계 저장 예외:', e instanceof Error ? e.message : e)
  }
}
