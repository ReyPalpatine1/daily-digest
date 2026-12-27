-- 보안 강화 3단계: 요청 제한.
-- ★ 코드 배포(PR 병합) "전에" 실행한다. Supabase SQL Editor에 전체를 붙여넣고 실행. 재실행 안전.
--   새 테이블과 함수만 추가하므로 지금 돌고 있는 코드와 기존 데이터에는 영향이 없다.
-- 되돌리기: sql/rate_limit_rollback.sql

BEGIN;

-- 최근 요청 시각을 제한 대상(기능 + 회원 ID 또는 IP의 HMAC)마다 한 행에 둔다. 원본 IP는 저장하지 않는다.
CREATE TABLE IF NOT EXISTS public.rate_limits (
  key        text PRIMARY KEY,
  hits       timestamptz[] NOT NULL DEFAULT '{}',
  expires_at timestamptz   NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS rate_limits_expires_idx ON public.rate_limits (expires_at);

ALTER TABLE public.rate_limits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.rate_limits FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.rate_limits TO service_role;

-- 요청 1건을 센다. 0이면 허용, 0보다 크면 거부이며 그 초 뒤에 다시 할 수 있다.
-- 지난 p_window_seconds초 동안의 요청이 p_limit건을 넘지 않는다. 거부한 요청은 세지 않는다.
-- 같은 key의 동시 요청은 행 잠금으로 차례로 처리한다.
CREATE OR REPLACE FUNCTION public.consume_rate_limit(p_key text, p_limit integer, p_window_seconds integer) RETURNS integer
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_window interval := make_interval(secs => p_window_seconds);
  v_now timestamptz;
  v_hits timestamptz[];
BEGIN
  LOOP
    INSERT INTO public.rate_limits (key) VALUES (p_key) ON CONFLICT (key) DO NOTHING;
    SELECT hits INTO v_hits FROM public.rate_limits WHERE key = p_key FOR UPDATE;
    EXIT WHEN FOUND; -- 그사이 정리 작업이 행을 지웠으면 다시 만든다
  END LOOP;

  v_now := clock_timestamp();
  SELECT coalesce(array_agg(h ORDER BY h), '{}') INTO v_hits FROM unnest(v_hits) AS h WHERE h > v_now - v_window;
  IF cardinality(v_hits) >= p_limit THEN
    RETURN greatest(1, ceil(extract(epoch FROM v_hits[cardinality(v_hits) - p_limit + 1] + v_window - v_now)))::integer;
  END IF;

  UPDATE public.rate_limits SET hits = v_hits || v_now, expires_at = v_now + v_window WHERE key = p_key;
  RETURN 0;
END $$;

REVOKE EXECUTE ON FUNCTION public.consume_rate_limit(text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_rate_limit(text, integer, integer) TO service_role;

COMMIT;

-- 확인: "결과"가 모두 OK면 정상.
SELECT '요청 제한 테이블은 서버만 접근' AS 항목,
       CASE WHEN (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.rate_limits'::regclass)
              AND NOT has_table_privilege('anon', 'public.rate_limits', 'SELECT')
              AND NOT has_table_privilege('authenticated', 'public.rate_limits', 'SELECT')
            THEN 'OK' ELSE '문제' END AS 결과
UNION ALL
SELECT '요청 제한 함수는 서버만 실행',
       CASE WHEN has_function_privilege('service_role', 'public.consume_rate_limit(text, integer, integer)', 'EXECUTE')
              AND NOT has_function_privilege('anon', 'public.consume_rate_limit(text, integer, integer)', 'EXECUTE')
              AND NOT has_function_privilege('authenticated', 'public.consume_rate_limit(text, integer, integer)', 'EXECUTE')
            THEN 'OK' ELSE '문제' END;
