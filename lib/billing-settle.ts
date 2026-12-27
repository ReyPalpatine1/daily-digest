// 결제 결과 확정 (서버 전용) — 화면 요청, 웹훅, cron이 모두 이 파일의 규칙으로 결제를 확정한다.
// ⚠️ 토스 시크릿·service_role 클라이언트를 쓰므로 클라이언트 컴포넌트에서 import 금지.
//
// ★ 원칙
//   · "승인됐는지 모르는" 결제를 실패로 적지 않는다. unknown으로 두고 토스 재조회로만 확정한다.
//   · 완료 처리(settlePayment)는 DB 함수가 결제 기록과 플랜 반영을 한 트랜잭션으로 묶는다 —
//     여러 경로가 동시에 불러도 이용 기간은 한 번만 붙는다(sql/payment_integrity.sql).
//   · 실패 기록은 아직 확정되지 않은 행(pending·unknown)에만 쓴다. 늦게 온 실패 응답이 완료를 덮지 못한다.
// ★ 로그에는 회원 ID·주문번호·토스 에러 code만. paymentKey·빌링키·시크릿 금지.
import type { SupabaseClient } from '@supabase/supabase-js'
import { PERIOD_DAYS, TOSS_API, tossAuthHeader, type PaymentKind, type TossPaymentResponse } from './billing'
import { applyRefundToAccount } from './refund-apply'
import { sendAdminBillingAlert } from './admin-alert'

// 토스 결제 처리 API의 권장 Read Timeout(60초).
export const TOSS_APPROVE_TIMEOUT_MS = 60_000
const TOSS_LOOKUP_TIMEOUT_MS = 7000

const UNSETTLED_STATUSES = ['pending', 'unknown']
export const UNSETTLED_COLUMNS = 'id, user_id, order_id, amount, kind, status, claimed_at, billing_cycle'

export type UnsettledPayment = {
  id: string
  user_id: string
  order_id: string
  amount: number
  kind: PaymentKind
  status: string
  claimed_at: string | null
  billing_cycle: string | null
}

// 승인 요청의 멱등키 — 주문번호로 고정한다. 같은 주문을 다시 요청하면 항상 같은 키가 나간다.
export function approvalIdempotencyKey(orderId: string): string {
  return `approve_${orderId}`
}

export type ApprovalOutcome =
  | { state: 'done'; toss: TossPaymentResponse }
  | { state: 'failed'; code: string; message: string | null }
  | { state: 'unknown'; code: string }

// 4xx라도 "이미 처리됨"이나 일시 오류는 승인 여부를 말해 주지 않는다 → 재조회로 확인한다.
const AMBIGUOUS_CODES = new Set([
  'ALREADY_PROCESSED_PAYMENT',
  'DUPLICATED_ORDER_ID',
  'IDEMPOTENT_REQUEST_PROCESSING',
  'PROVIDER_ERROR',
])

// 토스 승인 요청 1회. 결과를 완료·실패·모름 셋으로만 나눈다(기록은 하지 않는다).
export async function requestApproval(params: {
  path: string
  contract: 'billing' | 'payment'
  orderId: string
  body: Record<string, unknown>
}): Promise<ApprovalOutcome> {
  const authHeader = tossAuthHeader(params.contract)
  // 요청을 보내지 않았지만 같은 주문의 앞선 요청이 있을 수 있어 실패로 단정하지 않는다.
  if (!authHeader) return { state: 'unknown', code: 'not_configured' }
  try {
    const res = await fetch(`${TOSS_API}${params.path}`, {
      method: 'POST',
      headers: {
        Authorization: authHeader,
        'Content-Type': 'application/json',
        'Idempotency-Key': approvalIdempotencyKey(params.orderId),
      },
      body: JSON.stringify(params.body),
      signal: AbortSignal.timeout(TOSS_APPROVE_TIMEOUT_MS),
    })
    const toss = await res.json().catch(() => ({})) as TossPaymentResponse
    if (res.ok) {
      return toss.status === 'DONE' && toss.paymentKey
        ? { state: 'done', toss }
        : { state: 'unknown', code: toss.status ?? 'invalid_response' }
    }
    const code = toss.code ?? String(res.status)
    // 코드가 없는 4xx는 토스가 아니라 중간 경로의 응답일 수 있다.
    if (res.status >= 500 || res.status === 409 || res.status === 429 || !toss.code || AMBIGUOUS_CODES.has(code)) {
      return { state: 'unknown', code }
    }
    return { state: 'failed', code, message: toss.message ?? null }
  } catch {
    return { state: 'unknown', code: 'network_error' }
  }
}

// 완료 확정 — 기록과 플랜 반영을 함께 한다. null이면 DB 반영 실패(다시 불러도 안전하다).
export async function settlePayment(
  client: SupabaseClient,
  orderId: string,
  toss: TossPaymentResponse,
  logTag: string
): Promise<{ planExpiresAt: string | null } | null> {
  const { data, error } = await client.rpc('settle_payment', {
    p_order_id: orderId,
    p_payment_key: toss.paymentKey ?? null,
    p_receipt_url: toss.receipt?.url ?? null,
    p_method: toss.method ?? null,
    p_period_days: PERIOD_DAYS,
  })
  if (error) {
    console.error(`[${logTag}] 결제 확정 실패(결제는 승인됨): order=${orderId}:`, error.message)
    return null
  }
  const row = data as { result?: string; plan_expires_at?: string | null } | null
  console.log(`[${logTag}] 결제 확정: order=${orderId} result=${row?.result ?? '-'}`)
  return { planExpiresAt: row?.plan_expires_at ?? null }
}

// 실패 확정. 이번 호출이 상태를 바꿨을 때만 true — 실패 횟수를 한 번만 세는 기준이 된다.
export async function markFailed(
  client: SupabaseClient,
  orderId: string,
  code: string,
  message: string | null,
  logTag: string
): Promise<boolean> {
  const { data, error } = await client
    .from('payments')
    .update({ status: 'failed', fail_code: code, fail_message: message })
    .eq('order_id', orderId)
    .in('status', UNSETTLED_STATUSES)
    .select('id')
  if (error) {
    console.error(`[${logTag}] 실패 기록 실패: order=${orderId}:`, error.message)
    return false
  }
  return (data?.length ?? 0) > 0
}

// 미확정 표시. 실패해도 행은 "승인 요청함(pending + claimed_at)"으로 남아 cron이 이어서 확인한다.
export async function markUnknown(
  client: SupabaseClient,
  orderId: string,
  code: string,
  logTag: string
): Promise<void> {
  console.warn(`[${logTag}] 결제 결과 미확정: order=${orderId} code=${code}`)
  const { error } = await client
    .from('payments')
    .update({ status: 'unknown', fail_code: code })
    .eq('order_id', orderId)
    .in('status', UNSETTLED_STATUSES)
  if (error) console.error(`[${logTag}] 미확정 기록 실패: order=${orderId}:`, error.message)
}

export type ResolveResult =
  | { state: 'done'; planExpiresAt: string | null }
  // changed: 이번 호출이 실패로 확정했는지(다른 경로가 먼저 확정했으면 false)
  | { state: 'failed'; code: string; message: string | null; changed: boolean }
  | { state: 'canceled' }              // 토스에서 이미 취소(환불)된 결제 — 계정 반영까지 마쳤다
  | { state: 'not_found' }             // 토스에 이 주문이 없다(승인 요청이 닿지 않았다)
  | { state: 'waiting'; code: string } // 토스가 아직 확정하지 않았거나 우리 쪽 반영에 실패했다
  | { state: 'lookup_failed'; code: string }

// 주문번호로 토스에 실제 상태를 조회해 확정한다.
// 결제 조회는 API 개별 연동 키(sk)로만 된다 — 키 종류가 다르면 lookup_failed로 남아 관리자에게 알린다.
export async function resolvePayment(
  client: SupabaseClient,
  row: UnsettledPayment,
  logTag: string
): Promise<ResolveResult> {
  const authHeader = tossAuthHeader(row.kind === 'auto' ? 'billing' : 'payment')
  if (!authHeader) return { state: 'lookup_failed', code: 'not_configured' }

  let toss: TossPaymentResponse
  try {
    const res = await fetch(`${TOSS_API}/payments/orders/${encodeURIComponent(row.order_id)}`, {
      headers: { Authorization: authHeader },
      signal: AbortSignal.timeout(TOSS_LOOKUP_TIMEOUT_MS),
    })
    toss = await res.json().catch(() => ({})) as TossPaymentResponse
    if (!res.ok) {
      if (res.status === 404 && toss.code === 'NOT_FOUND_PAYMENT') return { state: 'not_found' }
      const code = toss.code ?? String(res.status)
      console.error(`[${logTag}] 토스 주문 조회 실패: order=${row.order_id} code=${code}`)
      return { state: 'lookup_failed', code }
    }
  } catch {
    console.error(`[${logTag}] 토스 주문 조회 실패: order=${row.order_id} code=network_error`)
    return { state: 'lookup_failed', code: 'network_error' }
  }
  return applyTossState(client, row, toss, logTag)
}

// 토스가 답한 결제 상태를 우리 기록에 반영한다(재조회와 웹훅이 함께 쓴다).
export async function applyTossState(
  client: SupabaseClient,
  row: UnsettledPayment,
  toss: TossPaymentResponse,
  logTag: string
): Promise<ResolveResult> {
  if (toss.orderId !== row.order_id) return { state: 'waiting', code: 'order_mismatch' }

  const paid = toss.status === 'DONE' || toss.status === 'CANCELED' || toss.status === 'PARTIAL_CANCELED'
  if (paid) {
    if (toss.totalAmount !== row.amount || !toss.paymentKey) {
      await alertUnresolved(row, 'amount_mismatch')
      return { state: 'waiting', code: 'amount_mismatch' }
    }
    const settled = await settlePayment(client, row.order_id, toss, logTag)
    if (!settled) return { state: 'waiting', code: 'plan_sync_failed' }

    // 확정하기 전에 상점관리자에서 취소한 결제 — 완료로 맞춘 뒤 기존 환불 처리를 그대로 태운다.
    if (toss.status === 'CANCELED') {
      const refunded = await applyRefundToAccount(client, { paymentId: row.id, userId: row.user_id, logTag })
      if (!refunded.ok) await alertUnresolved(row, 'refund_not_applied')
      return { state: 'canceled' }
    }
    if (toss.status === 'PARTIAL_CANCELED') await alertUnresolved(row, 'partial_canceled')
    return { state: 'done', planExpiresAt: settled.planExpiresAt }
  }

  if (toss.status === 'ABORTED' || toss.status === 'EXPIRED') {
    const code = toss.failure?.code ?? toss.status
    const message = toss.failure?.message ?? null
    const changed = await markFailed(client, row.order_id, code, message, logTag)
    return { state: 'failed', code, message, changed }
  }
  return { state: 'waiting', code: toss.status ?? 'invalid_response' }
}

// 사람이 확인해야 하는 결제 — 같은 주문·사유는 한 번만 알린다.
export async function alertUnresolved(row: UnsettledPayment, code: string): Promise<void> {
  await sendAdminBillingAlert({
    reason: `payment_unresolved:${code}`,
    userId: row.user_id,
    orderId: row.order_id,
    headline: '결제 결과를 자동으로 확정하지 못했습니다',
    lines: [
      `user_id: ${row.user_id}`,
      `order_id: ${row.order_id}`,
      `사유: ${code}`,
      '중복 청구를 막기 위해 이 회원의 새 결제는 보류됩니다.',
      '토스 상점관리자에서 이 주문번호의 결제 상태를 확인해 주세요.',
    ],
  })
}

// 이 회원의 결과가 확정되지 않은 승인 요청(DB가 회원당 1건만 허용한다).
export async function findUnsettledPayment(
  client: SupabaseClient,
  userId: string
): Promise<{ row: UnsettledPayment | null; error: boolean }> {
  const { data, error } = await client
    .from('payments')
    .select(UNSETTLED_COLUMNS)
    .eq('user_id', userId)
    .in('status', UNSETTLED_STATUSES)
    .not('claimed_at', 'is', null)
    .limit(1)
    .maybeSingle()
  if (error) {
    console.error('[billing-settle] 미확정 결제 조회 실패:', userId, error.message)
    return { row: null, error: true }
  }
  return { row: (data as UnsettledPayment | null) ?? null, error: false }
}
