-- 결제 무결성 — 승인 선점, 청구 주기 중복 방지, 미확정(unknown) 상태, 결제 확정과 플랜 반영의 일원화.
-- Supabase SQL Editor에 전체를 붙여넣고 실행하세요. ★ 코드 배포 "전에" 먼저 실행할 것.
--   · 이전 코드와도 호환된다(먼저 실행해도 지금 서비스가 깨지지 않는다). 재실행해도 안전하다.
--   · 되돌리기: 코드를 먼저 되돌린 뒤 sql/payment_integrity_rollback.sql
--
-- payments.status 값
--   pending  : 주문만 만든 상태. claimed_at이 있으면 토스에 승인을 요청한 상태다.
--   unknown  : 승인을 요청했지만 결과를 모르는 상태(통신 오류·5xx). 토스 재조회로만 확정한다.
--   done     : 승인 완료(다른 상태로 되돌릴 수 없다). 환불은 refunded_at으로 표시한다.
--   failed   : 승인 실패 확정.
--   canceled : 승인 요청 전에 우리가 막은 주문.

BEGIN;

ALTER TABLE public.payments
  ADD COLUMN IF NOT EXISTS claimed_at    timestamptz,  -- 승인 요청을 선점한 시각
  ADD COLUMN IF NOT EXISTS billing_cycle timestamptz;  -- 정기 갱신이 이어받는 이용 기간의 만료일(청구 주기 식별자)

ALTER TABLE public.payments DROP CONSTRAINT IF EXISTS payments_status_check;
ALTER TABLE public.payments ADD CONSTRAINT payments_status_check
  CHECK (status IN ('pending', 'unknown', 'done', 'failed', 'canceled')) NOT VALID;

-- 이전 코드가 남긴 미마감 자동결제(회원별 최신 1건)를 재조회 대상으로 넣는다.
UPDATE public.payments p
SET claimed_at = p.created_at
WHERE p.id IN (
    SELECT DISTINCT ON (user_id) id FROM public.payments
    WHERE kind = 'auto' AND status = 'pending'
    ORDER BY user_id, created_at DESC
  )
  AND p.claimed_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM public.payments q
    WHERE q.user_id = p.user_id AND q.claimed_at IS NOT NULL AND q.status IN ('pending', 'unknown')
  );

-- 회원당 결과가 확정되지 않은 승인 요청은 1건만.
CREATE UNIQUE INDEX IF NOT EXISTS payments_one_in_progress_uniq
  ON public.payments (user_id)
  WHERE claimed_at IS NOT NULL AND status IN ('pending', 'unknown');

-- 같은 청구 주기는 한 번만 결제된다. 실패는 재시도할 수 있어야 하므로 제외한다.
CREATE UNIQUE INDEX IF NOT EXISTS payments_billing_cycle_uniq
  ON public.payments (user_id, billing_cycle)
  WHERE billing_cycle IS NOT NULL AND refunded_at IS NULL AND status IN ('pending', 'unknown', 'done');

-- 완료된 결제는 다른 상태로 바꿀 수 없다.
CREATE OR REPLACE FUNCTION public.guard_payment_done()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF OLD.status = 'done' AND NEW.status IS DISTINCT FROM 'done' THEN
    RAISE EXCEPTION 'completed payment cannot change status' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS guard_payment_done ON public.payments;
CREATE TRIGGER guard_payment_done
  BEFORE UPDATE ON public.payments
  FOR EACH ROW EXECUTE FUNCTION public.guard_payment_done();

-- 유료 플랜 반영. 만료일 규칙은 여기 한 곳에만 둔다(lib/plan-sync.ts applyPaidPlan이 호출).
--   auto    : 지금부터 p_period_days일
--   onetime : max(기존 만료일, 지금) + p_period_days일 — 남은 기간 뒤에 이어붙는다(이용약관 제7조 2항)
-- p_keep_cancel: 정기 갱신의 확정이 늦어지는 사이 회원이 해지를 예약했으면 그 예약을 지킨다.
CREATE OR REPLACE FUNCTION public.apply_paid_plan(
  p_user_id uuid, p_kind text, p_period_days int, p_keep_cancel boolean DEFAULT false
)
RETURNS timestamptz
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_current timestamptz;
  v_expires timestamptz;
BEGIN
  IF p_kind NOT IN ('auto', 'onetime') OR p_period_days IS NULL OR p_period_days <= 0 THEN
    RAISE EXCEPTION 'invalid plan arguments';
  END IF;

  SELECT plan_expires_at INTO v_current FROM public.profiles WHERE id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'profile not found';
  END IF;

  v_expires := CASE WHEN p_kind = 'onetime' THEN greatest(coalesce(v_current, now()), now()) ELSE now() END
               + p_period_days * interval '24 hours';

  UPDATE public.profiles SET
    plan = 'pro',
    plan_status = CASE WHEN p_kind = 'auto' THEN 'active' ELSE 'onetime' END,
    plan_expires_at = v_expires,
    plan_changed_at = now(),
    trial_ending_notified_at = NULL,
    trial_ended_notified_at = NULL,
    trial_ending_popup_seen_at = NULL,
    trial_ended_popup_seen_at = NULL,
    renew_fail_count = 0,
    renew_failed_at = NULL,
    renew_notified_at = NULL,
    sub_ended_notified_at = NULL,
    cancel_at_period_end = CASE WHEN p_kind = 'auto' AND NOT p_keep_cancel THEN false ELSE cancel_at_period_end END
  WHERE id = p_user_id;

  -- 무료 강등 때 잠긴 채널을 되살린다.
  UPDATE public.channels SET is_active = true WHERE user_id = p_user_id;

  RETURN v_expires;
END $$;

-- 자동결제 승인 선점. 반환: claimed | in_progress | not_due | not_allowed | cycle_paid
--   start : 회원이 직접 시작한 첫 결제
--   renew : 정기 갱신(cron)
-- 회원 행을 잠근 채 조건을 다시 보므로, 겹친 요청이 오래된 화면·목록을 들고 있어도 한 번만 선점된다.
CREATE OR REPLACE FUNCTION public.claim_auto_payment(
  p_user_id uuid, p_order_id text, p_amount int, p_mode text
)
RETURNS text
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_profile record;
  v_cycle timestamptz;
BEGIN
  IF p_mode NOT IN ('start', 'renew') THEN
    RAISE EXCEPTION 'invalid mode';
  END IF;

  SELECT plan, plan_status, plan_expires_at, cancel_at_period_end, renew_failed_at
  INTO v_profile FROM public.profiles WHERE id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'profile not found';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.payments
    WHERE user_id = p_user_id AND claimed_at IS NOT NULL AND status IN ('pending', 'unknown')
  ) THEN
    RETURN 'in_progress';
  END IF;

  IF p_mode = 'start' THEN
    IF v_profile.plan = 'vip' OR v_profile.plan_status = 'active'
       OR (v_profile.plan = 'pro' AND v_profile.plan_expires_at > now()) THEN
      RETURN 'not_allowed';
    END IF;
  ELSE
    IF v_profile.plan_status IS DISTINCT FROM 'active' OR v_profile.cancel_at_period_end
       OR v_profile.plan_expires_at IS NULL OR v_profile.plan_expires_at > now()
       OR v_profile.renew_failed_at > now() - interval '24 hours' THEN
      RETURN 'not_due';
    END IF;
    v_cycle := v_profile.plan_expires_at;
  END IF;

  BEGIN
    INSERT INTO public.payments (user_id, order_id, amount, kind, status, claimed_at, billing_cycle)
    VALUES (p_user_id, p_order_id, p_amount, 'auto', 'pending', now(), v_cycle);
  EXCEPTION WHEN unique_violation THEN
    RETURN 'cycle_paid';
  END;
  RETURN 'claimed';
END $$;

-- 1개월권 승인 선점. 반환: claimed | done | in_progress(같은 주문) | busy(다른 결제가 진행 중) | closed | not_found
CREATE OR REPLACE FUNCTION public.claim_onetime_payment(
  p_user_id uuid, p_order_id text, p_payment_key text
)
RETURNS text
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_payment record;
BEGIN
  PERFORM 1 FROM public.profiles WHERE id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'profile not found';
  END IF;

  SELECT id, status, claimed_at INTO v_payment FROM public.payments
  WHERE order_id = p_order_id AND user_id = p_user_id AND kind = 'onetime' FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF v_payment.status = 'done' THEN RETURN 'done'; END IF;
  IF v_payment.status NOT IN ('pending', 'unknown') THEN RETURN 'closed'; END IF;
  IF v_payment.claimed_at IS NOT NULL THEN RETURN 'in_progress'; END IF;

  IF EXISTS (
    SELECT 1 FROM public.payments
    WHERE user_id = p_user_id AND claimed_at IS NOT NULL AND status IN ('pending', 'unknown')
  ) THEN
    RETURN 'busy';
  END IF;

  UPDATE public.payments SET claimed_at = now(), payment_key = p_payment_key WHERE id = v_payment.id;
  RETURN 'claimed';
END $$;

-- 결제 확정 — 완료 기록과 플랜 반영을 한 트랜잭션에서 한 번만 한다.
-- ★ 토스 응답이나 재조회로 승인(DONE)과 금액을 확인한 뒤에만 호출할 것.
-- 반환: { result: applied | already_done | vip_kept, plan_expires_at }
CREATE OR REPLACE FUNCTION public.settle_payment(
  p_order_id text, p_payment_key text, p_receipt_url text, p_method text, p_period_days int
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_user_id uuid;
  v_plan text;
  v_expires timestamptz;
  v_payment record;
  v_kind text;
  v_result text := 'applied';
BEGIN
  -- 잠금 순서는 선점 함수와 같다(회원 → 결제). 순서가 다르면 교착이 생긴다.
  SELECT user_id INTO v_user_id FROM public.payments WHERE order_id = p_order_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'payment not found';
  END IF;
  SELECT plan, plan_expires_at INTO v_plan, v_expires
  FROM public.profiles WHERE id = v_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'profile not found';
  END IF;
  SELECT id, status, kind, billing_cycle INTO v_payment
  FROM public.payments WHERE order_id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'payment not found';
  END IF;

  IF v_payment.status = 'done' THEN
    RETURN jsonb_build_object('result', 'already_done', 'plan_expires_at', v_expires);
  END IF;

  UPDATE public.payments SET
    status = 'done',
    payment_key = p_payment_key,
    receipt_url = p_receipt_url,
    method = p_method,
    fail_code = NULL,
    fail_message = NULL
  WHERE id = v_payment.id;

  IF v_plan = 'vip' THEN
    -- 확정이 늦어지는 사이 관리자가 VIP를 지정한 경우 — 덮어쓰지 않는다.
    v_result := 'vip_kept';
  ELSE
    -- 카드가 없으면 자동 갱신으로 켜지 않는다. 켜면 다음 갱신이 실패해 강등된다.
    v_kind := CASE
      WHEN v_payment.kind = 'auto'
        AND EXISTS (SELECT 1 FROM public.billing_keys WHERE user_id = v_user_id) THEN 'auto'
      ELSE 'onetime' END;
    v_expires := public.apply_paid_plan(v_user_id, v_kind, p_period_days, v_payment.billing_cycle IS NOT NULL);
  END IF;

  RETURN jsonb_build_object('result', v_result, 'plan_expires_at', v_expires);
END $$;

-- 서버(service_role)만 실행할 수 있다.
DO $$
DECLARE
  f regprocedure;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname IN ('apply_paid_plan', 'claim_auto_payment', 'claim_onetime_payment', 'settle_payment', 'guard_payment_done')
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
END $$;

COMMIT;

-- PostgREST가 새 함수·컬럼을 바로 알아보게 한다.
NOTIFY pgrst, 'reload schema';

-- 확인: "결과"가 모두 OK면 정상.
SELECT '새 함수 4개가 있고 회원·비로그인은 실행할 수 없음' AS 항목,
       CASE WHEN count(*) = 4
             AND NOT bool_or(has_function_privilege('anon', p.oid, 'EXECUTE')
                             OR has_function_privilege('authenticated', p.oid, 'EXECUTE'))
            THEN 'OK' ELSE '문제' END AS 결과
FROM pg_proc p
WHERE p.pronamespace = 'public'::regnamespace
  AND p.proname IN ('apply_paid_plan', 'claim_auto_payment', 'claim_onetime_payment', 'settle_payment')
UNION ALL
SELECT '중복 방지 인덱스 2개',
       CASE WHEN to_regclass('public.payments_one_in_progress_uniq') IS NOT NULL
             AND to_regclass('public.payments_billing_cycle_uniq') IS NOT NULL THEN 'OK' ELSE '문제' END
UNION ALL
SELECT '완료 상태 보호 트리거',
       CASE WHEN EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'guard_payment_done'
                         AND tgrelid = 'public.payments'::regclass) THEN 'OK' ELSE '문제' END
UNION ALL
SELECT '토스에서 직접 확인할 옛 결제 없음',
       CASE WHEN count(*) = 0 THEN 'OK' ELSE '확인 필요: ' || string_agg(order_id, ', ') END
FROM public.payments
WHERE (kind = 'auto' AND status = 'pending' AND claimed_at IS NULL)
   OR (status = 'failed' AND fail_code = 'network_error');
