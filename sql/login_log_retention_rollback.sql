-- sql/login_log_retention.sql 되돌리기. 자동 삭제만 멈춘다(이미 지운 기록은 돌아오지 않는다). 재실행 안전.
-- 코드가 배포된 상태에서 실행하면 새벽 정리가 이 항목만 실패로 기록하고 나머지 정리는 계속한다.
DROP FUNCTION IF EXISTS public.delete_old_login_logs();
