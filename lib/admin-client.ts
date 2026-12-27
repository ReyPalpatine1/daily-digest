// 화면용 관리자 여부 조회. 관리자 목록은 서버에만 있으며 브라우저에는 본인의 여부만 내려온다.
let cached: { userId: string; result: Promise<boolean> } | null = null

export function fetchIsAdmin(userId: string): Promise<boolean> {
  if (cached?.userId === userId) return cached.result
  const result = fetch('/api/admin/me')
    .then(res => {
      if (!res.ok) throw new Error(`admin check failed (${res.status})`)
      return res.json()
    })
    .then(data => data?.isAdmin === true)
    .catch(e => {
      console.error('[admin-client] 관리자 확인 실패:', e)
      cached = null // 다음 호출에서 다시 확인한다
      return false
    })
  cached = { userId, result }
  return result
}
