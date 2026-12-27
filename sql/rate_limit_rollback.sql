-- sql/rate_limit.sql 되돌리기. 코드를 먼저 이전 버전으로 되돌려 배포한 뒤 실행한다. 재실행 안전.
-- 새 코드가 돌고 있을 때 실행해도 기능은 계속 동작하고 요청 제한만 풀린다.
BEGIN;
DROP FUNCTION IF EXISTS public.consume_rate_limit(text, integer, integer);
DROP TABLE IF EXISTS public.rate_limits;
COMMIT;
