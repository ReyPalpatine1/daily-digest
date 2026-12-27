-- sql/payment_integrity.sql 되돌리기. ★ 이전 코드를 먼저 배포한 뒤 실행할 것.
--   (새 코드가 도는 동안 실행하면 결제가 모두 거절된다. 잘못 청구되지는 않는다)
-- 결과가 확정되지 않은 결제가 남아 있으면 중단한다 — 이전 코드는 이 상태를 확정하지 못한다.
-- claimed_at·billing_cycle 컬럼은 남긴다. 이전 코드에 영향이 없고, 지우면 결제 이력을 잃는다.

BEGIN;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.payments
    WHERE status = 'unknown' OR (status = 'pending' AND claimed_at IS NOT NULL)
  ) THEN
    RAISE EXCEPTION '미확정 결제가 남아 있습니다. 토스 결제 내역을 확인해 정리한 뒤 다시 실행하세요.';
  END IF;
END $$;

DROP TRIGGER IF EXISTS guard_payment_done ON public.payments;
DROP FUNCTION IF EXISTS public.guard_payment_done();
DROP FUNCTION IF EXISTS public.settle_payment(text, text, text, text, int);
DROP FUNCTION IF EXISTS public.claim_onetime_payment(uuid, text, text);
DROP FUNCTION IF EXISTS public.claim_auto_payment(uuid, text, int, text);
DROP FUNCTION IF EXISTS public.apply_paid_plan(uuid, text, int, boolean);
DROP INDEX IF EXISTS public.payments_billing_cycle_uniq;
DROP INDEX IF EXISTS public.payments_one_in_progress_uniq;
ALTER TABLE public.payments DROP CONSTRAINT IF EXISTS payments_status_check;

COMMIT;

NOTIFY pgrst, 'reload schema';
