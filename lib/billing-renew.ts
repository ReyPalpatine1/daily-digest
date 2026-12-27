// 정기 갱신 + 결제 실패 대응(dunning) — 서버 전용, cron에서 15분마다 호출된다.
// ⚠️ SUPABASE_SERVICE_KEY 를 사용하므로 서버(라우트 핸들러)에서만 import 할 것.
//
// 왜 필요한가
//   runTrialNotifications는 trialing/onetime만 본다. 즉 자동 갱신(active) 사용자는
//   만료돼도 아무 일도 일어나지 않는 구멍이 있었다. 이 함수가 그 구멍을 메운다.
//
// 15분마다 도는 cron에서 중복 결제가 나지 않도록 세 겹으로 막는다.
//   1) 성공하면 plan_expires_at이 30일 뒤로 밀려 대상 쿼리에서 빠진다.
//   2) 실패하면 대상에 남으므로, renew_failed_at으로 "마지막 시도 후 24시간" 재시도 간격을 둔다.
//   3) 청구 직전에 DB가 회원당 1건·청구 주기당 1건만 선점시킨다(claim_auto_payment). 실행이 겹쳐도 한 번만 청구된다.
//
// 승인 결과를 모르는 결제(unknown)는 실패로 세지 않는다. resolveUnsettledPayments가 매 주기 토스에 다시 조회해
// 확정하며, 확정될 때까지 그 회원에게는 새로 청구하지 않는다.
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { nowUtc } from './time'
import { chargeWithBillingKey, retryRenewalApproval } from './billing-charge'
import {
  alertUnresolved, markFailed, resolvePayment, UNSETTLED_COLUMNS, type UnsettledPayment,
} from './billing-settle'
import { syncUserPlan } from './plan-sync'
import { PERIOD_DAYS } from './billing'
import { sendAdminBillingAlert } from './admin-alert'
import { sendRenewFailedEmail, sendSubEndedEmail } from './mailer'

// Cloudflare Workers는 모듈 로드 시점에 process.env가 비어 있으므로(요청 처리 시점에 채워짐)
// service client를 최상단이 아니라 첫 사용 시점에 lazy 생성한다.
let _supabase: SupabaseClient | null = null
function getSupabase(): SupabaseClient {
  if (!_supabase) {
    _supabase = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_KEY!
    )
  }
  return _supabase
}
const supabase: SupabaseClient = new Proxy({} as SupabaseClient, {
  get(_target, prop, receiver) {
    const client = getSupabase()
    const value = Reflect.get(client as object, prop, receiver)
    return typeof value === 'function' ? value.bind(client) : value
  },
})

const HOUR_MS = 60 * 60 * 1000

// 재시도 간격 — 하루 1회.
const RETRY_INTERVAL_MS = 24 * HOUR_MS
// 이 횟수만큼 실패하면 무료로 강등한다.
const MAX_FAIL_COUNT = 3
// 결제-플랜 대조(reconcile) 조회 범위. 한 주기(30일)에 여유를 둔 값이다.
const RECONCILE_WINDOW_DAYS = 35

// 승인 요청이 아직 처리 중일 수 있는 시간(토스 최대 60초)을 넘긴 결제만 재조회한다.
const UNSETTLED_MIN_AGE_MS = 3 * 60 * 1000
// 토스에 주문이 없다는 답을 "승인 요청이 닿지 않았다"로 받아들이기까지의 여유.
const NOT_FOUND_GRACE_MS = 5 * 60 * 1000
// 이만큼 지나도 확정되지 않으면 관리자에게 알린다.
const UNSETTLED_ALERT_MS = HOUR_MS
// 한 번에 확인할 건수와 시간 상한 — 토스 장애가 뒤이은 다이제스트 발송을 늦추지 않게 한다.
const UNSETTLED_BATCH = 50
const UNSETTLED_BUDGET_MS = 30 * 1000

// 발송 로케일·수신 주소. 다이제스트와 같은 규칙으로 settings.email을 우선한다.
async function resolveRecipient(
  userId: string,
  fallbackEmail: string | null
): Promise<{ to: string | null; locale: string }> {
  try {
    const { data } = await supabase
      .from('settings')
      .select('locale, email')
      .eq('user_id', userId)
      .maybeSingle()
    return { to: data?.email || fallbackEmail, locale: data?.locale ?? 'ko' }
  } catch {
    return { to: fallbackEmail, locale: 'ko' }
  }
}

type RenewTarget = {
  id: string
  email: string | null
  plan_expires_at: string
  renew_fail_count: number | null
  renew_failed_at: string | null
  renew_notified_at: string | null
}

// 만료된 자동 갱신 사용자를 재결제하고, 실패하면 재시도·안내·강등까지 처리한다.
export async function runRenewals(): Promise<void> {
  try {
    const now = nowUtc()

    // 새로 청구하기 전에 지난 결제의 결과부터 확정한다.
    await resolveUnsettledPayments(now)

    const { data: targets, error } = await supabase
      .from('profiles')
      .select('id, email, plan_expires_at, renew_fail_count, renew_failed_at, renew_notified_at')
      .eq('plan_status', 'active')
      .eq('cancel_at_period_end', false) // 해지 예약자는 만료일에 그대로 종료된다
      .not('plan_expires_at', 'is', null)
      .lte('plan_expires_at', now.toISOString())

    if (error) {
      console.error('[billing-renew] 대상 조회 실패:', error)
    } else {
      for (const target of (targets ?? []) as RenewTarget[]) {
        try {
          await renewOne(target, now)
        } catch (e) {
          // 한 명의 실패가 나머지를 막지 않게 한다.
          console.error(`[billing-renew] 처리 실패 user=${target.id}:`, e)
        }
      }
    }

    // 강등은 됐는데 안내 메일이 아직 못 나간 사용자를 따로 훑는다.
    // 강등되면 위 대상 쿼리에서 빠지므로, 이 정리 루프가 없으면 메일 발송 실패가 영구 미발송이 된다.
    await sendPendingEndedNotices(now)

    // 만료됐지만 갱신 대상이 아닌 계정(1개월권·체험 등)을 정리한다.
    await sweepExpiredNonRenewing(now)

    // 결제는 됐는데 플랜이 그만큼 반영되지 않은 계정을 대조해 관리자에게 알린다(자동 복구 없음).
    await reconcilePaidPlans(now)
  } catch (e) {
    console.error('[billing-renew] 실행 실패:', e)
  }
}

// 결과가 확정되지 않은 결제를 토스에 다시 조회해 확정한다(자동 갱신·첫 결제·1개월권 공통).
async function resolveUnsettledPayments(now: Date): Promise<void> {
  const { data, error } = await supabase
    .from('payments')
    .select(UNSETTLED_COLUMNS)
    .in('status', ['pending', 'unknown'])
    .not('claimed_at', 'is', null)
    .lt('claimed_at', new Date(now.getTime() - UNSETTLED_MIN_AGE_MS).toISOString())
    .order('claimed_at', { ascending: false })
    .limit(UNSETTLED_BATCH)
  if (error) {
    console.error('[billing-renew] 미확정 결제 조회 실패:', error)
    return
  }

  const startedAt = Date.now()
  for (const row of (data ?? []) as UnsettledPayment[]) {
    if (Date.now() - startedAt > UNSETTLED_BUDGET_MS) {
      console.warn('[billing-renew] 미확정 결제 확인 시간 초과 — 나머지는 다음 주기에 처리')
      return
    }
    try {
      await resolveOne(row, now)
    } catch (e) {
      console.error(`[billing-renew] 미확정 결제 처리 실패 order=${row.order_id}:`, e)
    }
  }
}

async function resolveOne(row: UnsettledPayment, now: Date): Promise<void> {
  const ageMs = now.getTime() - Date.parse(row.claimed_at ?? '')
  const isRenewal = row.billing_cycle !== null
  const resolved = await resolvePayment(supabase, row, 'billing-renew')

  if (resolved.state === 'done' || resolved.state === 'canceled') return

  if (resolved.state === 'failed') {
    if (resolved.changed && isRenewal) await recordRenewFailure(row.user_id, now, resolved.code)
    return
  }

  if (resolved.state === 'not_found') {
    if (ageMs < NOT_FOUND_GRACE_MS) return

    // 승인 요청이 토스에 닿지 않았다 → 청구되지 않았다.
    // 정기 갱신은 아직 결제할 때가 맞으면 같은 주문·같은 멱등키로 다시 요청한다.
    // 하루가 지나도 안 되면 실패로 확정해 기존 재시도 규칙에 넘긴다.
    if (isRenewal && ageMs < RETRY_INTERVAL_MS) {
      const { data: profile, error } = await supabase
        .from('profiles')
        .select('plan_status, cancel_at_period_end, plan_expires_at')
        .eq('id', row.user_id)
        .maybeSingle()
      if (error) return
      const stillDue =
        profile?.plan_status === 'active' && profile.cancel_at_period_end === false &&
        Date.parse(profile.plan_expires_at ?? '') === Date.parse(row.billing_cycle ?? '')
      if (stillDue) {
        const result = await retryRenewalApproval(supabase, row, 'billing-renew')
        if (!result.ok && !['payment_pending', 'plan_sync_failed', 'canceled'].includes(result.code)) {
          await recordRenewFailure(row.user_id, now, result.code)
        }
        return
      }
    }
    // 회원이 시작한 결제(첫 결제·1개월권)는 나중에 몰래 청구하지 않는다. 해지한 갱신도 마찬가지다.
    const changed = await markFailed(supabase, row.order_id, 'NOT_FOUND_PAYMENT', null, 'billing-renew')
    if (changed && isRenewal) await recordRenewFailure(row.user_id, now, 'NOT_FOUND_PAYMENT')
    return
  }

  // waiting·lookup_failed — 그대로 두고 다음 주기에 다시 본다. 오래가면 사람이 확인한다.
  if (ageMs > UNSETTLED_ALERT_MS) await alertUnresolved(row, resolved.code)
}

async function renewOne(target: RenewTarget, now: Date): Promise<void> {
  // 재시도 간격 — 마지막 시도로부터 24시간이 지나지 않았으면 건너뛴다.
  // 이게 없으면 실패한 사용자를 15분마다 다시 긁게 된다.
  //
  // 로그를 남기는 이유: 여기서 조용히 return하면 "갱신이 시도되지 않았다"는 사실만 남고
  // 이유가 아무 데도 기록되지 않는다. 실제로 강등 사고를 조사할 때 이 구간과
  // 아래 재청구 보류 가드를 로그로 구분할 수 없어 원인 확정이 막혔다.
  if (target.renew_failed_at) {
    const since = now.getTime() - new Date(target.renew_failed_at).getTime()
    if (since < RETRY_INTERVAL_MS) {
      const waitMinutes = Math.ceil((RETRY_INTERVAL_MS - since) / (60 * 1000))
      console.log(
        `[billing-renew] 재시도 간격 대기 중 skip: user=${target.id} ` +
          `last_failed=${target.renew_failed_at} fail_count=${target.renew_fail_count ?? 0} ` +
          `남은대기=${waitMinutes}분`
      )
      return
    }
  }

  // 최근 24시간 안에 마친 결제나 결과가 확정되지 않은 결제가 있으면 다시 긁지 않는다.
  //
  // runRenewals는 루프 시작 전에 대상 목록을 한 번 읽고 회원별로 순회한다. 실행이 겹치면 그 사이 다른 실행이
  // 결제를 마쳤을 수 있다. 최종 방어는 청구 직전의 DB 선점(claim_auto_payment)이고, 여기서는 미리 걸러
  // 불필요한 요청을 줄인다. 갱신이 하루 늦는 것보다 이중 청구가 훨씬 무겁다는 기준을 따른다.
  //
  // 승인 실패('failed')는 대상이 아니므로 24시간 재시도 흐름은 그대로다.
  const { data: unsettled, error: unsettledError } = await supabase
    .from('payments')
    .select('order_id, status')
    .eq('user_id', target.id)
    .in('status', ['pending', 'unknown', 'done'])
    .gte('created_at', new Date(now.getTime() - RETRY_INTERVAL_MS).toISOString())
    .limit(1)

  if (unsettledError) {
    // 확인이 안 되면 긁지 않는다 — 갱신이 하루 늦는 것보다 이중 청구가 훨씬 무겁다.
    console.error(`[billing-renew] 최근 결제 조회 실패 → 재청구 보류 user=${target.id}:`, unsettledError)
    return
  }
  if (unsettled?.length) {
    const row = unsettled[0] as { order_id: string; status: string }
    console.warn(
      `[billing-renew] 최근 결제가 남아 있어 재청구 보류: user=${target.id} order=${row.order_id} status=${row.status}`
    )
    return
  }

  const orderId = `renew_${target.id.slice(0, 8)}_${Date.now()}`
  const result = await chargeWithBillingKey(supabase, target.id, orderId, 'renew', 'billing-renew')

  // 성공 — 결제 확정(settle_payment)이 만료일을 30일 뒤로 밀고 실패 상태도 이미 초기화했다.
  if (result.ok) {
    console.log(`[billing-renew] 갱신 성공: ${target.id} → ${result.planExpiresAt}`)
    return
  }

  // 청구하지 않았거나 결과를 아직 모르는 경우 — "결제 실패"가 아니므로 횟수를 세지 않는다.
  if (['payment_pending', 'in_progress', 'not_due', 'not_allowed', 'cycle_paid', 'canceled'].includes(result.code)) {
    console.log(`[billing-renew] 갱신 보류: user=${target.id} order=${orderId} code=${result.code}`)
    return
  }

  // DB 문제로 청구를 시작하지 못했다. 회원 잘못이 아니므로 실패로 세지 않고(3회면 강등된다) 알린다.
  if (result.code === 'record_failed') {
    await sendAdminBillingAlert({
      reason: 'claim_failed',
      userId: target.id,
      // 주문이 만들어지지 않았으므로 청구 주기로 묶는다 — 같은 주기에 한 번만 알린다.
      orderId: `renew_${target.id.slice(0, 8)}_${Date.parse(target.plan_expires_at)}`,
      headline: '정기 갱신 결제를 시작하지 못했습니다',
      lines: [
        `user_id: ${target.id}`,
        '결제 기록을 DB에 남기지 못해 청구하지 않았습니다. 15분마다 다시 시도합니다.',
        'sql/payment_integrity.sql 적용 여부와 DB 상태를 확인해 주세요.',
      ],
    })
    return
  }

  // ★ 승인은 났는데 DB 반영만 실패한 경우 — 이것도 "결제 실패"가 아니다.
  //   결제는 unknown으로 남고, 다음 주기에 resolveUnsettledPayments가 다시 반영한다.
  if (result.code === 'plan_sync_failed') {
    console.error(`[billing-renew] 승인됐으나 플랜 반영 실패: user=${target.id} order=${orderId}`)
    await sendAdminBillingAlert({
      reason: 'plan_sync_failed',
      userId: target.id,
      orderId,
      headline: '결제는 승인됐으나 플랜이 반영되지 않았습니다',
      lines: [
        `user_id: ${target.id}`,
        `order_id: ${orderId}`,
        '정기 갱신 결제가 토스에서 승인된 뒤 DB 반영이 실패했습니다.',
        '15분마다 자동으로 다시 반영합니다. 그동안 이 회원에게 새로 청구하지 않습니다.',
        '한 시간 넘게 확정되지 않으면 알림이 한 번 더 갑니다.',
      ],
    })
    return
  }

  await applyRenewFailure(target, now, result.code)
}

// 재조회로 뒤늦게 확정된 갱신 실패를 기존 실패 처리에 넘긴다.
async function recordRenewFailure(userId: string, now: Date, code: string): Promise<void> {
  const { data, error } = await supabase
    .from('profiles')
    .select('id, email, plan_expires_at, renew_fail_count, renew_failed_at, renew_notified_at')
    .eq('id', userId)
    .eq('plan_status', 'active')
    .eq('cancel_at_period_end', false) // 그사이 해지했으면 세지 않는다
    .maybeSingle()
  if (error) {
    console.error(`[billing-renew] 실패 처리 대상 조회 실패 user=${userId}:`, error)
    return
  }
  if (data) await applyRenewFailure(data as RenewTarget, now, code)
}

// 갱신 실패 1회 처리 — 횟수·시도 시각 기록, 첫 실패 안내, 3회째 강등.
async function applyRenewFailure(target: RenewTarget, now: Date, code: string): Promise<void> {
  // 카운트를 올리고 시도 시각을 남긴다. 플랜은 아직 내리지 않는다.
  // 읽은 값과 같을 때만 올린다 — 실행이 겹쳐도 한 번의 실패를 두 번 세지 않는다.
  const prevCount = target.renew_fail_count ?? 0
  const failCount = prevCount + 1
  const { data: counted, error: failError } = await supabase
    .from('profiles')
    .update({ renew_fail_count: failCount, renew_failed_at: now.toISOString() })
    .eq('id', target.id)
    .eq('renew_fail_count', prevCount)
    .select('id')
  if (failError) {
    console.error(`[billing-renew] 실패 상태 기록 실패 user=${target.id}:`, failError)
    return // 기록이 안 되면 다음 주기에 무한 재시도가 되므로 여기서 멈춘다
  }
  if (!counted?.length) return // 겹친 실행이 이미 셌다
  console.warn(`[billing-renew] 갱신 실패(${failCount}/${MAX_FAIL_COUNT}): ${target.id} code=${code}`)

  if (failCount >= MAX_FAIL_COUNT) {
    // 강등은 기존 경로를 그대로 쓴다 — syncUserPlan이 free 전환 + 채널 정리 +
    // 발송 수단 복구를 한 곳에서 처리한다(대상은 이미 만료 상태라 조건을 만족한다).
    //
    // ★ downgradeAwaitingRenewal — syncUserPlan은 "갱신 대기 중(active + 해지 예약 없음)"인
    //   계정을 강등하지 않는다(발송 라우트가 dunning 중인 사용자를 잘라내던 것을 막기 위해서다).
    //   3회 실패를 판정한 이 자리가 바로 그 예외를 풀 유일한 지점이다. 넘기지 않으면
    //   실패가 아무리 쌓여도 계정이 영원히 Pro로 남는다.
    await syncUserPlan(target.id, { downgradeAwaitingRenewal: true })
    console.log(`[billing-renew] 3회 실패 → 무료 강등: ${target.id}`)
    // 안내는 아래 정리 루프가 보낸다(발송 실패 시 다음 주기에 재시도되도록).
    return
  }

  // 첫 실패에만 안내한다. 재시도 중 매번 보내면 같은 내용이 3통 간다.
  // renew_notified_at은 결제 성공 시 null로 초기화되므로 다음 실패 주기에는 다시 발송된다.
  if (failCount === 1 && !target.renew_notified_at) {
    const { to, locale } = await resolveRecipient(target.id, target.email)
    if (!to) {
      console.warn(`[billing-renew] 수신 주소 없음 skip user=${target.id}`)
      return
    }
    // 발송이 예외 없이 끝난 경우에만 플래그를 남긴다 — 실패하면 다음 주기에 재시도된다.
    await sendRenewFailedEmail(to, locale)
    const { error: flagError } = await supabase
      .from('profiles')
      .update({ renew_notified_at: now.toISOString() })
      .eq('id', target.id)
    if (flagError) {
      console.error(`[billing-renew] 안내 플래그 기록 실패(중복 발송 가능) user=${target.id}:`, flagError)
    }
  }
}

// 만료됐는데 갱신 대상이 아닌 Pro 계정(1개월권·체험·해지 예약 등)을 무료로 내린다.
//
// 이들은 지금까지 API를 한 번 태워야(syncUserPlan) 강등됐다. 접속하지 않는 계정은
// plan='pro'인 채로 남아 관리자 통계의 Pro 수가 부풀려 보였다.
// VIP는 만료 개념이 없으므로 plan='pro' 조건에서 자연히 빠진다.
// ※ 체험·1개월권 종료 안내 메일은 cron에서 먼저 도는 runTrialNotifications가 보낸다.
//    여기서는 안내를 보내지 않고 상태만 맞춘다.
//
// 대상은 두 갈래다. PostgREST의 or()로 한 번에 긁을 수도 있지만, 갈래마다 뒤처리가 달라
// (해지 예약은 예약 플래그도 되돌려야 한다) 조회를 나눈다. neq와 NULL이 or() 안에서 어떻게
// 평가되는지에 기대지 않게 되는 것도 이점이다.
//   (가) plan_status != 'active'                     — 1개월권·체험 등, 애초에 갱신되지 않는 계정
//   (나) plan_status = 'active' + 해지 예약(cancel_at_period_end=true)
async function sweepExpiredNonRenewing(now: Date): Promise<void> {
  await sweepExpiredNonActive(now)
  await sweepExpiredCanceled(now)
}

// (가) 갱신 상태가 아닌 만료 Pro — 기존 동작 그대로.
async function sweepExpiredNonActive(now: Date): Promise<void> {
  const { data: expired, error } = await supabase
    .from('profiles')
    .select('id')
    .eq('plan', 'pro')
    .neq('plan_status', 'active')
    .not('plan_expires_at', 'is', null)
    .lt('plan_expires_at', now.toISOString())

  if (error) {
    console.error('[billing-renew] 만료 정리 대상 조회 실패:', error)
    return
  }

  for (const p of (expired ?? []) as { id: string }[]) {
    try {
      // 강등 경로는 기존 것을 그대로 쓴다(채널 정리·발송 수단 복구 포함).
      await syncUserPlan(p.id)
      console.log(`[billing-renew] 만료 정리 → 무료 강등: ${p.id}`)
    } catch (e) {
      console.error(`[billing-renew] 만료 정리 실패 user=${p.id}:`, e)
    }
  }
}

// (나) 해지를 예약하고 만료된 자동 갱신 계정.
//
// 왜 필요한가
//   runRenewals는 cancel_at_period_end=true를 갱신 대상에서 빼고, 위 (가)는 active를 뺀다.
//   그래서 "해지 예약 + 만료" 계정이 양쪽 어디에도 걸리지 않고 plan_status='active'로 남았다.
//   plan_status='active'는 추가 구매를 막는 조건이라(lib/purchase-guard.ts), 마음을 바꿔
//   다시 구독하려는 사용자가 409로 막혔다. 해지했다가 재구독하는 것은 흔한 흐름이다.
//
// ★ cancel_at_period_end=false인 active 계정은 절대 포함하지 않는다.
//   그들은 runRenewals의 갱신 대상이고 결제 실패로 재시도 중일 수 있다.
//   여기서 강등하면 정상 갱신 흐름과 충돌한다.
async function sweepExpiredCanceled(now: Date): Promise<void> {
  const { data: expired, error } = await supabase
    .from('profiles')
    .select('id')
    .eq('plan', 'pro')
    .eq('plan_status', 'active')
    .eq('cancel_at_period_end', true)
    .not('plan_expires_at', 'is', null)
    .lt('plan_expires_at', now.toISOString())

  if (error) {
    console.error('[billing-renew] 해지 예약 만료 정리 대상 조회 실패:', error)
    return
  }

  for (const p of (expired ?? []) as { id: string }[]) {
    try {
      // 강등은 기존 경로를 그대로 쓴다(채널 정리·발송 수단 복구 포함).
      await syncUserPlan(p.id)

      // 해지 예약이 소비됐으므로 플래그를 되돌린다.
      // ★ 순서를 바꾸면 안 된다 — 먼저 false로 만들고 강등이 실패하면 그 계정은
      //   'active' + 만료 + 예약 없음이 되어 runRenewals의 재결제 대상이 된다.
      //   반대로 이 갱신만 실패하면 플래그가 true로 남는데, 재구독 시
      //   applyPaidPlan·activateAutoRenew가 false로 되돌리므로 해가 없다.
      const { error: flagError } = await supabase
        .from('profiles')
        .update({ cancel_at_period_end: false })
        .eq('id', p.id)
      if (flagError) {
        console.error(`[billing-renew] 해지 예약 플래그 정리 실패 user=${p.id}:`, flagError)
      }
      console.log(`[billing-renew] 해지 예약 만료 → 무료 강등: ${p.id}`)
    } catch (e) {
      console.error(`[billing-renew] 해지 예약 만료 정리 실패 user=${p.id}:`, e)
    }
  }
}

// 강등됐지만 종료 안내를 아직 못 보낸 사용자에게 발송한다.
// sub_ended_notified_at을 워터마크로 써서 한 번만 나간다.
//
// ★ 워터마크가 renew_notified_at과 별개인 이유
//   예전엔 이 조건이 renew_notified_at is null이었다. 그런데 그 컬럼은 1차 실패 안내가
//   이미 채우고 있어서, 안내를 받은 계정은 종료 안내 대상에 영영 들어오지 못했다.
//   남는 대상은 "수신 주소가 없어 1차를 건너뛴 계정"뿐이었고 그들에겐 보낼 주소가 없었다.
//   결과적으로 아무에게도 종료 안내가 가지 않았다. 한 컬럼에 두 의미를 담은 것이 원인이므로
//   강등 직전에 renew_notified_at을 되돌리는 식으로 때우지 않고 컬럼을 분리했다
//   (sql/add_sub_ended_notified.sql).
async function sendPendingEndedNotices(now: Date): Promise<void> {
  const { data: pending, error } = await supabase
    .from('profiles')
    .select('id, email')
    .eq('plan_status', 'none')
    .gte('renew_fail_count', MAX_FAIL_COUNT)
    .is('sub_ended_notified_at', null)

  if (error) {
    console.error('[billing-renew] 종료 안내 대상 조회 실패:', error)
    return
  }

  for (const p of (pending ?? []) as { id: string; email: string | null }[]) {
    try {
      const { to, locale } = await resolveRecipient(p.id, p.email)
      if (!to) {
        console.warn(`[billing-renew] 수신 주소 없음 skip user=${p.id}`)
        continue
      }
      await sendSubEndedEmail(to, locale)
      // 발송이 예외 없이 끝난 경우에만 워터마크를 남긴다 — 실패하면 다음 주기에 재시도된다.
      const { error: flagError } = await supabase
        .from('profiles')
        .update({ sub_ended_notified_at: now.toISOString() })
        .eq('id', p.id)
      if (flagError) {
        console.error(`[billing-renew] 종료 안내 플래그 기록 실패(중복 발송 가능) user=${p.id}:`, flagError)
      } else {
        console.log(`[billing-renew] 종료 안내 발송 완료: ${p.id}`)
      }
    } catch (e) {
      // 발송 실패 시 플래그가 안 남으므로 다음 주기에 재시도된다.
      console.error(`[billing-renew] 종료 안내 발송 실패 user=${p.id}:`, e)
    }
  }
}

type DonePayment = {
  user_id: string | null
  order_id: string
  created_at: string
}

// 결제 기록과 플랜 상태를 대조해 어긋난 계정을 관리자에게 알린다.
//
// 왜 필요한가
//   payments와 profiles는 별개 쿼리이고 트랜잭션 경계가 없다. 그런데 지금까지 정리 로직은
//   "pro인데 만료됨 → free" 한 방향만 봤고, 반대 방향("결제됐는데 free")은 아무도 보지 않았다.
//   그래서 결제 후 플랜이 날아간 사고가 자가 치유되지 않고 그대로 남았다. 이 대조가 안전망이다.
//
// ★ 자동 복구는 하지 않는다.
//   환불 처리처럼 관리자가 의도적으로 강등한 경우를 되돌리면 안 되므로, 알림만 보내고 판단은 사람이 한다.
//
// 반복 발송 방지는 sendAdminBillingAlert가 order_id를 워터마크로 삼아 처리한다(건당 1회).
async function reconcilePaidPlans(now: Date): Promise<void> {
  const since = new Date(now.getTime() - RECONCILE_WINDOW_DAYS * 24 * HOUR_MS).toISOString()

  const { data: payments, error } = await supabase
    .from('payments')
    .select('user_id, order_id, created_at')
    .eq('status', 'done')
    .gte('created_at', since)
    .order('created_at', { ascending: false })

  if (error) {
    console.error('[billing-renew] 결제 대조 대상 조회 실패:', error)
    return
  }

  // 사용자별 최신 결제 1건만 본다 — 한 사람에게 결제 수만큼 알림이 가지 않게 한다.
  // 최신순으로 정렬돼 있으므로 처음 만난 행이 그 사용자의 최신 결제다.
  const latestByUser = new Map<string, { orderId: string; paidAt: Date }>()
  for (const p of (payments ?? []) as DonePayment[]) {
    if (!p.user_id || latestByUser.has(p.user_id)) continue
    latestByUser.set(p.user_id, { orderId: p.order_id, paidAt: new Date(p.created_at) })
  }
  if (latestByUser.size === 0) return

  const { data: profiles, error: profileError } = await supabase
    .from('profiles')
    .select('id, plan, plan_expires_at')
    .in('id', Array.from(latestByUser.keys()))

  if (profileError) {
    console.error('[billing-renew] 결제 대조 프로필 조회 실패:', profileError)
    return
  }

  const profileById = new Map<string, { plan: string | null; plan_expires_at: string | null }>()
  for (const p of (profiles ?? []) as { id: string; plan: string | null; plan_expires_at: string | null }[]) {
    profileById.set(p.id, { plan: p.plan, plan_expires_at: p.plan_expires_at })
  }

  for (const [userId, paid] of latestByUser) {
    try {
      // 그 결제가 보장하는 이용 기간의 끝. 이미 지났으면 free여도 정상이라 대조 대상이 아니다
      // (조회 범위를 35일로 잡은 것은 여유일 뿐이고, 판정은 이 30일 기준으로 한다).
      const expectedExpiry = new Date(paid.paidAt.getTime() + PERIOD_DAYS * 24 * HOUR_MS)
      if (expectedExpiry <= now) continue

      const profile = profileById.get(userId)
      if (!profile) continue // 탈퇴 등으로 프로필이 없는 경우 — 대조할 대상이 없다

      const expiresAt = profile.plan_expires_at ? new Date(profile.plan_expires_at) : null
      // VIP와 만료 없는 Pro(관리자 지정)는 결제분 이상을 보장하므로 정상으로 본다.
      const coversPaidPeriod =
        (profile.plan === 'pro' || profile.plan === 'vip') &&
        (!expiresAt || expiresAt >= expectedExpiry)
      if (coversPaidPeriod) continue

      console.warn(
        `[billing-renew] 결제-플랜 불일치: user=${userId} order=${paid.orderId} ` +
          `plan=${profile.plan} expires=${profile.plan_expires_at} expected>=${expectedExpiry.toISOString()}`
      )
      await sendAdminBillingAlert({
        reason: 'plan_not_applied',
        userId,
        orderId: paid.orderId,
        headline: '결제 내역이 있는데 플랜이 반영돼 있지 않습니다',
        lines: [
          `user_id: ${userId}`,
          `order_id: ${paid.orderId}`,
          `결제 시각: ${paid.paidAt.toISOString()}`,
          `보장돼야 할 만료일: ${expectedExpiry.toISOString()} 이후`,
          `현재 플랜: ${profile.plan ?? '(없음)'} / 만료일: ${profile.plan_expires_at ?? '(없음)'}`,
          '환불 등으로 의도적으로 내린 계정이면 무시해 주세요. 자동 복구는 하지 않습니다.',
        ],
      })
    } catch (e) {
      // 한 명의 실패가 나머지 대조를 막지 않게 한다.
      console.error(`[billing-renew] 결제 대조 실패 user=${userId}:`, e)
    }
  }
}
