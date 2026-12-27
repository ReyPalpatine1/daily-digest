-- 로그인 기록 3개월 자동 삭제 (개인정보처리방침 제3조: 로그인 기록 3개월)
-- Supabase SQL Editor에서 전체 실행. 여러 번 실행해도 안전하다.
--
-- ※ 이 SQL은 기록을 지우지 않는다. 함수를 만들고, 처음 지워질 범위를 보여 주기만 한다.
--   실제 삭제는 배포 뒤 매일 새벽 정리(lib/daily-cleanup.ts)가 이 함수를 부를 때 일어난다.
-- 대상은 Supabase Auth의 감사 기록(auth.audit_log_entries)뿐이다.
-- 회원 계정(auth.users)과 로그인 상태(auth.sessions)는 건드리지 않는다.

CREATE OR REPLACE FUNCTION public.delete_old_login_logs()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_count integer;
BEGIN
  DELETE FROM auth.audit_log_entries WHERE created_at < pg_catalog.now() - interval '3 months';
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END $$;

REVOKE EXECUTE ON FUNCTION public.delete_old_login_logs() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_old_login_logs() TO service_role;

-- ═══ 확인 ═══ 위 두 줄이 OK여야 한다. 아래 네 줄은 처음 지워질 범위(한국 시간).
WITH logs AS (
  SELECT count(*) AS total,
         count(*) FILTER (WHERE created_at < now() - interval '3 months') AS old,
         min(created_at) AS oldest
  FROM auth.audit_log_entries
), fn AS (
  SELECT p.oid, r.rolname, r.rolsuper OR r.rolbypassrls AS bypass
  FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
  WHERE p.oid = 'public.delete_old_login_logs()'::regprocedure
)
SELECT 항목, 결과 FROM (
  SELECT 1 AS n, '함수는 서버만 실행' AS 항목,
         CASE WHEN has_function_privilege('service_role', oid, 'EXECUTE')
               AND NOT has_function_privilege('anon', oid, 'EXECUTE')
               AND NOT has_function_privilege('authenticated', oid, 'EXECUTE') THEN 'OK' ELSE '문제' END AS 결과 FROM fn
  UNION ALL
  SELECT 2, '함수가 로그인 기록을 지울 수 있음',
         CASE WHEN has_table_privilege(fn.rolname, c.oid, 'SELECT') AND has_table_privilege(fn.rolname, c.oid, 'DELETE')
               AND (NOT c.relrowsecurity OR fn.bypass OR pg_get_userbyid(c.relowner) = fn.rolname) THEN 'OK' ELSE '문제' END
    FROM fn, pg_class c WHERE c.oid = 'auth.audit_log_entries'::regclass
  UNION ALL SELECT 3, '전체 로그인 기록', total || '건' FROM logs
  UNION ALL SELECT 4, '가장 오래된 기록', coalesce(to_char(oldest AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD HH24:MI'), '없음') FROM logs
  UNION ALL SELECT 5, '지금 기준 삭제 경계', to_char((now() - interval '3 months') AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD HH24:MI') || ' 이전'
  UNION ALL SELECT 6, '처음에 지워질 기록', old || '건' FROM logs
) t ORDER BY n;
