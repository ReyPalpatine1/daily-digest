// 빌링키 결제 실행 (서버 전용) — 라우트(/api/billing/charge)와 cron(정기 갱신)이 같이 쓴다.
// ⚠️ TOSS_SECRET_KEY(자동결제 계약)·SUPABASE_SERVICE_KEY 경로라 클라이언트에서 import 금지.
//
// 이 함수가 책임지는 범위는 "승인을 선점하고 카드로 긁고 결과를 확정하는 것"까지다.
// 안내 문구·실패 횟수·강등은 호출부가 정한다. 겹친 요청은 DB 선점(claim_auto_payment)이 막는다.
import type { SupabaseClient } from '@supabase/supabase-js'
import { PRICE_MONTHLY, ORDER_NAME, tossAuthHeader } from './billing'
import {
  requestApproval, settlePayment, markFailed, markUnknown, resolvePayment, UNSETTLED_COLUMNS,
  type UnsettledPayment,
} from './billing-settle'

export type ChargeResult =
  | { ok: true; planExpiresAt: string | null; receiptUrl: string | null }
  // 청구하지 않았거나 실패가 확정된 경우의 code
  //   not_configured·no_card·record_failed : 승인 요청 전에 끊었다
  //   in_progress·not_due·not_allowed·cycle_paid : 선점하지 못했다(다른 결제가 진행 중이거나 결제할 때가 아니다)
  //   canceled : 승인 뒤 토스에서 취소됐다
  //   그 밖 : 토스 실패 코드
  // 결과를 아직 모르는 경우의 code — 실패로 다루지 말 것. cron이 이어서 확정한다.
  //   payment_pending  : 승인 여부 미확정
  //   plan_sync_failed : 승인됐으나 DB 반영 실패
  | { ok: false; code: string; message: string | null }

const fail = (code: string, message: string | null = null): ChargeResult => ({ ok: false, code, message })

type BillingCredential = { billing_key: string; customer_key: string }

async function loadBillingKey(client: SupabaseClient, userId: string): Promise<BillingCredential | null | 'error'> {
  const { data, error } = await client
    .from('billing_keys')
    .select('billing_key, customer_key')
    .eq('user_id', userId)
    .maybeSingle()
  if (error) return 'error'
  return data?.billing_key ? (data as BillingCredential) : null
}

// orderId는 호출부가 만들어 넘긴다(auto_ / renew_ 접두로 유입 경로를 구분하기 위해서다).
// mode: start(회원이 시작한 첫 결제) | renew(정기 갱신) — 선점 조건이 다르다.
export async function chargeWithBillingKey(
  client: SupabaseClient,
  userId: string,
  orderId: string,
  mode: 'start' | 'renew',
  logTag: string
): Promise<ChargeResult> {
  if (!tossAuthHeader('billing')) {
    console.error(`[${logTag}] TOSS_SECRET_KEY 미설정`)
    return fail('not_configured')
  }

  // 1) 빌링키 — 카드가 지워졌으면 결제 자체가 불가능하다.
  const billing = await loadBillingKey(client, userId)
  if (billing === 'error') return fail('record_failed')
  if (!billing) return fail('no_card')

  // 2) 승인 선점 — 주문 기록(pending)을 남기면서 회원당 1건만 통과시킨다.
  const { data: claim, error: claimError } = await client.rpc('claim_auto_payment', {
    p_user_id: userId,
    p_order_id: orderId,
    p_amount: PRICE_MONTHLY,
    p_mode: mode,
  })
  if (claimError) {
    console.error(`[${logTag}] 결제 선점 실패(청구하지 않음):`, userId, claimError.message)
    return fail('record_failed')
  }
  if (claim !== 'claimed') {
    console.warn(`[${logTag}] 결제 선점 안 됨(청구하지 않음): user=${userId} result=${claim}`)
    return fail(typeof claim === 'string' ? claim : 'record_failed')
  }

  // 3) 승인 요청과 확정.
  return approve(client, { userId, orderId, amount: PRICE_MONTHLY, billing }, logTag)
}

// 이미 선점한 정기 갱신 주문의 승인을 다시 요청한다 — 주문번호와 멱등키가 같아 두 번 청구되지 않는다.
export async function retryRenewalApproval(
  client: SupabaseClient,
  row: UnsettledPayment,
  logTag: string
): Promise<ChargeResult> {
  const billing = await loadBillingKey(client, row.user_id)
  if (billing === 'error') return fail('payment_pending')
  if (!billing) {
    const changed = await markFailed(client, row.order_id, 'no_card', null, logTag)
    return fail(changed ? 'no_card' : 'payment_pending')
  }
  return approve(client, { userId: row.user_id, orderId: row.order_id, amount: row.amount, billing }, logTag)
}

async function approve(
  client: SupabaseClient,
  order: { userId: string; orderId: string; amount: number; billing: BillingCredential },
  logTag: string
): Promise<ChargeResult> {
  const { userId, orderId, amount, billing } = order
  const outcome = await requestApproval({
    path: `/billing/${encodeURIComponent(billing.billing_key)}`,
    contract: 'billing',
    orderId,
    body: { customerKey: billing.customer_key, amount, orderId, orderName: ORDER_NAME },
  })

  if (outcome.state === 'done') {
    const settled = await settlePayment(client, orderId, outcome.toss, logTag)
    if (!settled) {
      await markUnknown(client, orderId, 'plan_sync_failed', logTag)
      return fail('plan_sync_failed')
    }
    return { ok: true, planExpiresAt: settled.planExpiresAt, receiptUrl: outcome.toss.receipt?.url ?? null }
  }

  if (outcome.state === 'failed') {
    console.error(`[${logTag}] 승인 실패: user=${userId} order=${orderId} code=${outcome.code}`)
    const changed = await markFailed(client, orderId, outcome.code, outcome.message, logTag)
    // 다른 경로가 먼저 확정했으면 그 결과가 맞다 — 여기서 실패로 다시 세지 않는다.
    return changed ? fail(outcome.code, outcome.message) : fail('payment_pending')
  }

  // 결과를 모른다 — 바로 한 번 조회하고, 그래도 모르면 cron에 맡긴다.
  await markUnknown(client, orderId, outcome.code, logTag)
  const { data: row, error } = await client
    .from('payments').select(UNSETTLED_COLUMNS).eq('order_id', orderId).maybeSingle()
  if (error || !row) return fail('payment_pending')

  const resolved = await resolvePayment(client, row as UnsettledPayment, logTag)
  if (resolved.state === 'done') return { ok: true, planExpiresAt: resolved.planExpiresAt, receiptUrl: null }
  if (resolved.state === 'failed' && resolved.changed) return fail(resolved.code, resolved.message)
  if (resolved.state === 'canceled') return fail('canceled')
  return fail('payment_pending')
}
