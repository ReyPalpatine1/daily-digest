-- sql/email_abuse_guard.sql 되돌리기.
-- ★ 순서: 코드를 먼저 이전 버전으로 되돌려 배포한 뒤 이 파일을 실행한다. 재실행 안전.
--   새 코드가 돌고 있을 때 실행하면 수신 주소 변경이 실패한다(메일 발송은 계속된다).
-- 회원의 설정과 수신 주소는 바뀌지 않는다.
--
-- 먼저 확인: 아직 보내지 않은 광고 동의·철회 통지가 있으면 함께 사라진다.
--   0이 아니면 새 코드가 켜진 상태에서 예약 작업이 보낼 때까지 기다린 뒤 되돌린다(최대 24시간).
--   SELECT count(*) FROM public.ad_consent_notices WHERE pending;

BEGIN;
DROP TRIGGER IF EXISTS guard_settings_email ON public.settings;
DROP FUNCTION IF EXISTS public.guard_settings_email();
DROP FUNCTION IF EXISTS public.request_email_change(uuid, text, text, integer);
DROP FUNCTION IF EXISTS public.confirm_email_change(text);
DROP FUNCTION IF EXISTS public.reserve_email_send(text, integer);
DROP FUNCTION IF EXISTS public.release_email_send(date, text);
DROP TABLE IF EXISTS public.email_change_requests;
DROP TABLE IF EXISTS public.email_send_daily;
DROP TABLE IF EXISTS public.ad_consent_notices;
COMMIT;
