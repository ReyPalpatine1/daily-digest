-- sql/security_watch.sql 되돌리기. 새 코드가 돌고 있을 때 실행해도 서비스는 계속되고 이상 감지만 멈춘다. 재실행 안전.
BEGIN;
DROP FUNCTION IF EXISTS public.bump_security_counters(jsonb);
DROP FUNCTION IF EXISTS public.claim_security_alert(text, integer);
DROP TABLE IF EXISTS public.security_counters;
DROP TABLE IF EXISTS public.security_alerts;
COMMIT;
