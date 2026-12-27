-- sql/api_budget.sql 되돌리기. 코드를 먼저 이전 버전으로 되돌려 배포한 뒤 실행한다. 재실행 안전.
-- 새 코드가 돌고 있을 때 실행해도 요약은 계속되고 비용 상한만 풀린다.
BEGIN;
DROP FUNCTION IF EXISTS public.reserve_api_budget(text, bigint, bigint, bigint, text);
DROP FUNCTION IF EXISTS public.settle_api_budget(text, text, bigint);
DROP FUNCTION IF EXISTS public.add_api_calls(uuid, text, date, integer);
DROP FUNCTION IF EXISTS public.claim_summary_job(text, text, uuid, integer);
DROP FUNCTION IF EXISTS public.finish_summary_job(text, text, uuid, text);
DROP TABLE IF EXISTS public.summary_jobs;
DROP TABLE IF EXISTS public.api_budget_usage;
COMMIT;
