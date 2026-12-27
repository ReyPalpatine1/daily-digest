import { NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { getAuthedUser } from '@/lib/route-auth'
import { isOnetimeAvailableOnServer } from '@/lib/billing'
import { checkPurchaseBlock } from '@/lib/purchase-guard'
import {
  requestApproval, settlePayment, markFailed, markUnknown, resolvePayment, UNSETTLED_COLUMNS,
  type UnsettledPayment,
} from '@/lib/billing-settle'

// 1개월권(단건 결제) 승인 — 결제창에서 돌아온 paymentKey를 서버가 승인 처리한다.
//
// 방어 세 가지가 이 라우트의 핵심이다.
//  1) 금액 대조: 클라이언트가 보낸 amount를 믿지 않고 payments에 저장해 둔 금액과 맞춘다.
//     다르면 승인하지 않는다(토스 문서가 요구하는 필수 검증 — 금액 위변조 방지).
//     승인 요청에 실을 금액도 클라이언트 값이 아니라 저장된 값을 쓴다.
//  2) 선점: 승인을 요청하기 전에 DB에서 이 주문을 잡는다(claim_onetime_payment).
//     새로고침이나 두 탭이 겹쳐도 한 번만 승인되고, 이미 done이면 성공으로 돌려준다.
//  3) 미확정: 통신 오류·5xx는 실패로 적지 않는다. 토스에 다시 조회해 확정하고,
//     그래도 모르면 payment_pending(202)으로 답한 뒤 cron이 이어서 확정한다.

const pending = () => NextResponse.json({ ok: false, error: 'payment_pending' }, { status: 202 })

export async function POST(req: Request) {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!
  const supabaseServiceRoleKey = process.env.SUPABASE_SERVICE_KEY!

  const user = await getAuthedUser()
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const body = await req.json().catch(() => null) as
    { paymentKey?: string; orderId?: string; amount?: number | string } | null
  const paymentKey = body?.paymentKey
  const orderId = body?.orderId
  if (typeof paymentKey !== 'string' || typeof orderId !== 'string' || !paymentKey || !orderId) {
    return NextResponse.json({ error: 'invalid_request' }, { status: 400 })
  }

  // 1개월권은 일반결제 계약의 시크릿으로 승인한다(자동결제 TOSS_SECRET_KEY가 아니다).
  // 키가 없으면 승인 자체를 할 수 없다 — 화면은 이 에러로 "준비 중" 안내를 띄운다.
  if (!isOnetimeAvailableOnServer()) {
    return NextResponse.json({ error: 'onetime_unavailable' }, { status: 503 })
  }

  const serviceClient = createClient(supabaseUrl, supabaseServiceRoleKey)

  const { data: order } = await serviceClient
    .from('payments')
    .select(`${UNSETTLED_COLUMNS}, payment_key, fail_code, fail_message`)
    .eq('order_id', orderId)
    .maybeSingle()

  if (!order) {
    return NextResponse.json({ error: 'unknown_order' }, { status: 404 })
  }
  // 남의 주문을 자기 계정으로 승인시키는 것을 막는다.
  if (order.user_id !== user.id) {
    return NextResponse.json({ error: 'forbidden' }, { status: 403 })
  }

  const paid = async (planExpiresAt?: string | null, receiptUrl: string | null = null) => {
    if (planExpiresAt) return NextResponse.json({ ok: true, planExpiresAt, receiptUrl })
    const { data: profile } = await serviceClient
      .from('profiles')
      .select('plan_expires_at')
      .eq('id', user.id)
      .single()
    return NextResponse.json({ ok: true, planExpiresAt: profile?.plan_expires_at ?? null, receiptUrl })
  }
  const failed = (code: string, message: string | null) =>
    NextResponse.json({ error: code, message }, { status: 400 })

  // 멱등 — 이미 승인된 주문이면 다시 승인하지 않는다(새로고침 대비).
  if (order.status === 'done') return paid()

  // 금액 위변조 검증 — 저장된 금액과 다르면 승인하지 않는다.
  const claimed = Number(body?.amount)
  if (!Number.isFinite(claimed) || claimed !== order.amount) {
    console.error('[billing/confirm] 금액 불일치:', user.id, {
      orderId,
      expected: order.amount,
      claimed: body?.amount ?? null,
    })
    // 이미 승인을 요청한 주문은 건드리지 않는다 — 주소창의 금액만 바꿔 진행 중인 결제를 실패로 만들 수 있다.
    await serviceClient
      .from('payments')
      .update({ status: 'failed', fail_code: 'AMOUNT_MISMATCH', fail_message: '결제 금액이 일치하지 않습니다.' })
      .eq('order_id', orderId)
      .eq('status', 'pending')
      .is('claimed_at', null)
    return NextResponse.json(
      { error: 'amount_mismatch', message: '결제 금액이 일치하지 않습니다.' },
      { status: 400 }
    )
  }

  // 승인 선점 — 여기를 통과한 요청만 새로 승인을 요청한다.
  const { data: claim, error: claimError } = await serviceClient.rpc('claim_onetime_payment', {
    p_user_id: user.id,
    p_order_id: orderId,
    p_payment_key: paymentKey,
  })
  if (claimError) {
    console.error('[billing/confirm] 결제 선점 실패(승인하지 않음):', user.id, claimError.message)
    return NextResponse.json({ error: 'record_failed' }, { status: 500 })
  }
  if (claim === 'done') return paid()
  if (claim === 'not_found') return NextResponse.json({ error: 'unknown_order' }, { status: 404 })
  if (claim === 'closed') {
    return failed((order.fail_code as string | null) ?? 'closed', (order.fail_message as string | null) ?? null)
  }
  // 같은 회원의 다른 결제가 아직 확정되지 않았다 — 이 주문은 승인하지 않으므로 청구되지 않는다.
  if (claim === 'busy') return pending()

  const row = order as unknown as UnsettledPayment
  // 토스 재조회 결과를 응답으로 바꾼다. null이면 아직 모른다.
  const resolveNow = async (): Promise<NextResponse | null> => {
    const resolved = await resolvePayment(serviceClient, row, 'billing/confirm')
    if (resolved.state === 'done') return paid(resolved.planExpiresAt)
    if (resolved.state === 'failed') return failed(resolved.code, resolved.message)
    if (resolved.state === 'canceled') return failed('canceled', null)
    return null
  }

  let approvalKey = paymentKey
  if (claim === 'in_progress') {
    // 앞선 요청의 결과가 확정되지 않았다(새로고침) — 먼저 토스에 물어보고,
    // 승인 전이면 아래에서 "같은 멱등키"로 다시 요청한다. 두 번 승인되지 않는다.
    const settled = await resolveNow()
    if (settled) return settled
    const { data: stored } = await serviceClient
      .from('payments').select('payment_key').eq('order_id', orderId).maybeSingle()
    if (!stored?.payment_key) return pending()
    approvalKey = stored.payment_key as string
  }

  // 구매 제한 — 주문 발급 이후 상태가 바뀌었을 수 있으므로 승인 직전에 다시 본다.
  // ★ 선점한 뒤에 본다: 먼저 보면 겹친 요청이 둘 다 통과할 수 있다.
  const { data: current, error: currentError } = await serviceClient
    .from('profiles')
    .select('plan, plan_status, plan_expires_at')
    .eq('id', user.id)
    .single()
  const block = current?.plan === 'vip' ? 'vip' : checkPurchaseBlock(current, 'onetime')
  if (currentError || block) {
    // 앞선 요청이 이미 승인을 요청했을 수 있는 주문은 취소로 적지 않는다.
    if (claim === 'in_progress') return pending()
    // 아직 토스에 요청하지 않았다 — 조회 실패면 선점을 풀고, 구매 제한이면 주문을 막는다.
    await serviceClient
      .from('payments')
      .update(block ? { status: 'canceled', fail_code: block } : { claimed_at: null })
      .eq('order_id', orderId)
      .eq('status', 'pending')
    if (!block) return NextResponse.json({ error: 'record_failed' }, { status: 500 })
    console.warn('[billing/confirm] 구매 제한으로 승인 거부:', user.id, block)
    return NextResponse.json({ error: block }, { status: 409 })
  }

  const outcome = await requestApproval({
    path: '/payments/confirm',
    contract: 'payment',
    orderId,
    // 금액은 저장된 값을 쓴다 — 클라이언트가 보낸 값은 위에서 대조용으로만 썼다.
    body: { paymentKey: approvalKey, orderId, amount: order.amount },
  })

  if (outcome.state === 'done') {
    const settled = await settlePayment(serviceClient, orderId, outcome.toss, 'billing/confirm')
    if (!settled) {
      // 결제는 승인됐다 — 실패로 답하지 않고 cron이 이어서 반영하게 둔다.
      await markUnknown(serviceClient, orderId, 'plan_sync_failed', 'billing/confirm')
      return pending()
    }
    return paid(settled.planExpiresAt, outcome.toss.receipt?.url ?? null)
  }

  if (outcome.state === 'failed') {
    console.error('[billing/confirm] 승인 실패:', user.id, { orderId, code: outcome.code })
    const changed = await markFailed(serviceClient, orderId, outcome.code, outcome.message, 'billing/confirm')
    // 겹친 요청이 먼저 확정했으면 그 결과를 따른다.
    if (!changed) {
      const { data: latest } = await serviceClient
        .from('payments').select('status').eq('order_id', orderId).maybeSingle()
      if (latest?.status === 'done') return paid()
      if (latest?.status !== 'failed') return pending()
    }
    return failed(outcome.code, outcome.message)
  }

  await markUnknown(serviceClient, orderId, outcome.code, 'billing/confirm')
  return (await resolveNow()) ?? pending()
}
