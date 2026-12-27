-- 관리자/서버 전용 함수(RPC)를 비로그인·회원이 실행할 수 있는지 점검(읽기 전용).
-- 둘 다 false면 정상(서버 service_role만 실행). 하나라도 true면 그 함수가 외부에 열려 있는 것.
SELECT p.oid::regprocedure::text AS 함수,
       has_function_privilege('anon', p.oid, 'EXECUTE')          AS 비로그인_실행가능,
       has_function_privilege('authenticated', p.oid, 'EXECUTE') AS 회원_실행가능
FROM pg_proc p
WHERE p.pronamespace = 'public'::regnamespace
  AND (p.proname LIKE 'admin\_%' OR p.proname IN ('delete_old_digests', 'increment_api_usage',
       'apply_paid_plan', 'claim_auto_payment', 'claim_onetime_payment', 'settle_payment',
       'request_email_change', 'confirm_email_change', 'reserve_email_send', 'release_email_send', 'consume_rate_limit',
       'reserve_api_budget', 'settle_api_budget', 'add_api_calls', 'claim_summary_job', 'finish_summary_job',
       'bump_security_counters', 'claim_security_alert', 'add_channel', 'delete_old_login_logs'))
ORDER BY 1;
