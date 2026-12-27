// 계정 삭제 공용 로직 — 회원 탈퇴(/api/account/delete)와 신규 가입 취소(/api/consent/decline)가 함께 쓴다.
// ⚠️ SUPABASE_SERVICE_KEY 클라이언트를 받는다 → 서버에서만 import.
// ⚠️ 공유 풀 테이블(videos, video_summaries, channel_fetch_state)은 다른 사용자가
//    재사용하는 공유 데이터이므로 절대 삭제하지 않는다.
// ⚠️ 외래키가 profiles(id)를 참조하고 ON DELETE CASCADE가 없으므로
//    반드시 '자식 → 부모' 순서로 삭제해야 한다.
// 반환: 성공 true / 중단·실패 false(호출부가 500으로 응답한다).
import type { SupabaseClient } from '@supabase/supabase-js'
import { archiveUserPayments } from '@/lib/payments-archive'
import { revokeStoredTossBillingKey } from '@/lib/billing-key-cleanup'
import { alertUnresolved, findUnsettledPayment, resolvePayment } from '@/lib/billing-settle'

export async function deleteUserAccount(
  serviceClient: SupabaseClient,
  userId: string,
  email: string | null,
  logTag: string,
): Promise<boolean> {
  // 탈퇴 회원의 공유 링크를 비공개로 돌린다(이용약관 제11조 4항) — 관리자 비공개 처리와 같은 blocked_at.
  // ★ 행은 지우지 않는다. share_reports가 참조할 수 있고 신고 기록은 1년 보관 의무가 있다.
  //   물리 삭제는 기존 만료 정리(cleanupExpiredShares)에 맡긴다.
  // ★ 실패하면 탈퇴를 중단한다. 아무것도 지우기 전이라 계정은 그대로 남고, 다시 시도할 수 있다.
  //   (계속 진행하면 약관과 달리 공유 링크가 공개된 채로 남는다)
  const { error: shareError } = await serviceClient
    .from('shared_summaries')
    .update({ blocked_at: new Date().toISOString() })
    .eq('shared_by', userId)
    .is('blocked_at', null)
  if (shareError) {
    console.error(`[${logTag}] 공유 비공개 처리 실패:`, shareError.message)
    return false
  }

  // 결과가 확정되지 않은 결제가 있으면 옮기기 전에 한 번 확정해 본다. 계정이 지워지면 더 확인할 수 없다.
  // 확정하지 못해도 탈퇴는 막지 않고, 청구됐을 수 있으므로 관리자에게 알린다.
  const { row: unsettled } = await findUnsettledPayment(serviceClient, userId)
  if (unsettled) {
    const resolved = await resolvePayment(serviceClient, unsettled, logTag)
    if (resolved.state !== 'done' && resolved.state !== 'failed' && resolved.state !== 'canceled') {
      await alertUnresolved(unsettled, 'account_deleted')
    }
  }

  // 결제 기록을 계정과 분리해 보관 테이블로 옮긴다(개인정보처리방침 제3조 3항 — 결제일로부터 5년).
  // ★ 이관이 실패하면 탈퇴를 중단한다. 그대로 진행하면 auth 삭제 시 CASCADE로 결제 기록이
  //   보관 없이 사라져 법정 보존 의무를 어기게 된다.
  try {
    const archived = await archiveUserPayments(serviceClient, userId, email)
    console.log(`[${logTag}] 결제 기록 이관: ${archived}건`)
  } catch (e) {
    console.error(`[${logTag}] 결제 기록 이관 실패:`, e instanceof Error ? e.message : e)
    return false
  }

  // 토스 쪽 빌링키 폐기 — billing_keys 행은 마지막 auth 삭제 때 CASCADE로 지워진다.
  // 실패해도 throw하지 않고 로그만 남긴다(토스 호출 실패로 탈퇴가 중단되면 안 된다).
  await revokeStoredTossBillingKey(serviceClient, userId, logTag)

  // 개인 데이터 삭제 — 자식 → 부모 순서.
  // 각 테이블은 user_id 컬럼 보유 확인됨(profiles만 PK가 id).
  // 삭제 실패는 로깅만 하고 계속 진행(마지막 profiles/auth 삭제 성공을 최종 기준으로 삼음).
  const childTables = [
    'send_log',     // (1) user_id
    'email_logs',   // (2) user_id
    'digests',      // (3) user_id
    'channels',     // (4) user_id
    'categories',   // (5) user_id
    'settings',     // (6) user_id
  ] as const
  // ※ 공유 풀(videos, video_summaries, channel_fetch_state)은 여기에 포함하지 않는다(삭제 금지).

  for (const table of childTables) {
    const { error } = await serviceClient.from(table).delete().eq('user_id', userId)
    if (error) {
      console.error(`[${logTag}] ${table} 삭제 실패:`, error.message)
    }
  }

  // (7) profiles — PK가 id
  const { error: profileError } = await serviceClient
    .from('profiles')
    .delete()
    .eq('id', userId)
  if (profileError) {
    console.error(`[${logTag}] profiles 삭제 실패:`, profileError.message)
  }

  // 마지막으로 계정 자체 삭제 (service key 필요 — 서버에서만 동작)
  const { error: authError } = await serviceClient.auth.admin.deleteUser(userId)
  if (authError) {
    console.error(`[${logTag}] auth 계정 삭제 실패:`, authError.message)
    return false
  }

  return true
}
