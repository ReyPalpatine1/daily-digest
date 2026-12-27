import { NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { getAuthedUser } from '@/lib/route-auth'
import { consentRequiredResponse } from '@/lib/consent'
import { PRICE_MONTHLY, ORDER_NAME, makeOrderId, isOnetimeAvailableOnServer } from '@/lib/billing'
import { checkPurchaseBlock } from '@/lib/purchase-guard'
import { findUnsettledPayment } from '@/lib/billing-settle'
import { rateLimited } from '@/lib/rate-limit'

// 1개월권(단건 결제) 주문번호 발급 — 결제창을 열기 "전에" 서버가 주문을 만들어 둔다.
//
// 왜 서버가 만드나
// - 클라이언트가 만든 orderId를 신뢰하면 남의 주문번호를 재사용하거나 금액이 다른 주문에
//   붙일 수 있다. order_id는 unique라 이 값이 곧 멱등성 키다.
// - 승인 단계(/api/billing/confirm)에서 "우리가 저장한 금액"과 대조하기 위해,
//   결제창을 열기 전에 금액을 pending으로 못박아 둔다. 이게 금액 위변조 방어의 기준점이다.
//
// 자동 갱신과 달리 1개월권은 이미 이용 중이어도 다시 살 수 있다(남은 기간 뒤에 이어붙는다).

export async function POST() {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!
  const supabaseServiceRoleKey = process.env.SUPABASE_SERVICE_KEY!

  const user = await getAuthedUser()
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  // 첫 로그인 동의(이용약관·만 14세 이상) 전에는 막는다.
  const consentBlock = await consentRequiredResponse(user.id)
  if (consentBlock) return consentBlock

  // 1개월권(일반결제 계약) 키가 아직 없으면 주문을 만들지 않는다(payments pending도 남기지 않는다).
  // 화면은 이 에러를 받으면 "준비 중" 안내를 띄운다.
  if (!isOnetimeAvailableOnServer()) {
    return NextResponse.json({ error: 'onetime_unavailable' }, { status: 503 })
  }

  const serviceClient = createClient(supabaseUrl, supabaseServiceRoleKey)

  // 구매 제한 — 결제창을 열기 전에 끊는다(주문 자체를 만들지 않는다).
  // 승인 단계(confirm)에도 같은 가드가 있다: 여기만 막으면 API 직접 호출로 우회된다.
  const { data: profile } = await serviceClient
    .from('profiles')
    .select('plan, plan_status, plan_expires_at')
    .eq('id', user.id)
    .single()

  if (profile?.plan === 'vip') {
    return NextResponse.json({ error: 'vip' }, { status: 409 })
  }
  const block = checkPurchaseBlock(profile, 'onetime')
  if (block) {
    return NextResponse.json({ error: block, planExpiresAt: profile?.plan_expires_at ?? null }, { status: 409 })
  }

  // 앞선 결제의 결과가 아직 확정되지 않았으면 결제창을 열지 않는다 — 두 번 결제하게 된다.
  const unsettled = await findUnsettledPayment(serviceClient, user.id)
  if (unsettled.error) {
    return NextResponse.json({ error: 'record_failed' }, { status: 500 })
  }
  if (unsettled.row) {
    return NextResponse.json({ error: 'payment_pending' }, { status: 409 })
  }

  const limited = await rateLimited('billing_order', user.id)
  if (limited) return limited

  const orderId = makeOrderId(user.id, 'onetime')

  const { error } = await serviceClient.from('payments').insert({
    user_id: user.id,
    order_id: orderId,
    amount: PRICE_MONTHLY,
    kind: 'onetime',
    status: 'pending',
  })
  if (error) {
    console.error('[billing/order] payments 기록 실패:', user.id, error.message)
    return NextResponse.json({ error: 'record_failed' }, { status: 500 })
  }

  return NextResponse.json({ orderId, amount: PRICE_MONTHLY, orderName: ORDER_NAME })
}
