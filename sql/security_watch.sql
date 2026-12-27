-- 보안 강화 6단계: 이상 행동 감지용 횟수 집계와 알림 쿨타임.
-- 새 테이블과 함수만 추가한다. 횟수만 저장하고 회원·IP·주소는 저장하지 않는다. 재실행 안전.
-- 되돌리기: sql/security_watch_rollback.sql

BEGIN;

CREATE TABLE IF NOT EXISTS public.security_counters (
  metric text        NOT NULL,
  bucket timestamptz NOT NULL, -- 15분 단위
  count  integer     NOT NULL DEFAULT 0,
  PRIMARY KEY (metric, bucket)
);
CREATE TABLE IF NOT EXISTS public.security_alerts (
  key     text PRIMARY KEY,
  last_at timestamptz NOT NULL
);

ALTER TABLE public.security_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.security_alerts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.security_counters, public.security_alerts FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.security_counters, public.security_alerts TO service_role;

-- {"http_401": 3, "admin_denied": 1} 형태로 받아 지금 구간에 더한다.
CREATE OR REPLACE FUNCTION public.bump_security_counters(p_counts jsonb) RETURNS void
LANGUAGE sql SET search_path = '' AS $$
  INSERT INTO public.security_counters AS c (metric, bucket, count)
  SELECT e.key, date_bin('15 minutes', now(), 'epoch'::timestamptz), e.value::integer
    FROM jsonb_each_text(p_counts) AS e ORDER BY e.key
  ON CONFLICT (metric, bucket) DO UPDATE SET count = c.count + excluded.count;
$$;

-- 같은 경고를 p_seconds 안에 다시 보내지 않도록 발송권을 선점한다. true면 보낸다.
CREATE OR REPLACE FUNCTION public.claim_security_alert(p_key text, p_seconds integer) RETURNS boolean
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  INSERT INTO public.security_alerts AS a (key, last_at) VALUES (p_key, now())
  ON CONFLICT (key) DO UPDATE SET last_at = now() WHERE a.last_at < now() - make_interval(secs => p_seconds);
  RETURN FOUND;
END $$;

REVOKE EXECUTE ON FUNCTION public.bump_security_counters(jsonb), public.claim_security_alert(text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bump_security_counters(jsonb), public.claim_security_alert(text, integer) TO service_role;

COMMIT;
