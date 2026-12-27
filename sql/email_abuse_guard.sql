-- 보안 강화 2단계: 이메일 악용 방지.
-- ★ 코드 배포(PR 병합) "전에" 실행한다. Supabase SQL Editor에 전체를 붙여넣고 실행. 재실행 안전.
--   기존 데이터는 바꾸지 않는다(이미 저장된 수신 주소는 그대로 쓴다).
--   실행 후 새 코드가 배포되기 전까지는 대시보드에서 수신 이메일을 바꿔도 기존 주소로 남는다.
--   다른 설정 저장과 메일 발송은 영향이 없다.
-- 되돌리기: sql/email_abuse_guard_rollback.sql

BEGIN;

-- 1) 수신 이메일 변경 인증 대기. 토큰 원문은 저장하지 않고 SHA-256 해시만 둔다.
CREATE TABLE IF NOT EXISTS public.email_change_requests (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  new_email    text NOT NULL,
  token_hash   text NOT NULL UNIQUE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  confirmed_at timestamptz,
  canceled_at  timestamptz
);
CREATE INDEX IF NOT EXISTS email_change_requests_user_idx  ON public.email_change_requests (user_id, created_at);
CREATE INDEX IF NOT EXISTS email_change_requests_email_idx ON public.email_change_requests (lower(new_email), created_at);

-- 2) 하루(한국 날짜) 발송량 집계. 한 날짜에 한 행.
CREATE TABLE IF NOT EXISTS public.email_send_daily (
  day           date PRIMARY KEY,
  total         integer NOT NULL DEFAULT 0,
  blocked       integer NOT NULL DEFAULT 0,       -- 상한 때문에 보내지 않은 시도 수
  by_kind       jsonb   NOT NULL DEFAULT '{}'::jsonb,
  alerted_level integer NOT NULL DEFAULT 0        -- 관리자에게 알린 단계(80, 100)
);

-- 3) 광고 수신 동의·철회 처리 결과 통지 대기. 회원당 한 행이라 마지막 상태만 남는다.
CREATE TABLE IF NOT EXISTS public.ad_consent_notices (
  user_id      uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  consent      boolean     NOT NULL,
  processed_at timestamptz NOT NULL,
  pending      boolean     NOT NULL DEFAULT true,
  last_sent_at timestamptz
);
CREATE INDEX IF NOT EXISTS ad_consent_notices_pending_idx ON public.ad_consent_notices (processed_at) WHERE pending;

-- 서버(service_role)만 읽고 쓴다.
ALTER TABLE public.email_change_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_send_daily      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ad_consent_notices    ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.email_change_requests, public.email_send_daily, public.ad_consent_notices FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.email_change_requests, public.email_send_daily, public.ad_consent_notices TO service_role;

-- 4) 인증 메일 요청. 제한 확인과 기록을 한 번에 처리한다(동시 요청에도 제한을 넘지 않는다).
--    60초에 1통, 회원당 24시간 5통, 받는 주소당 24시간 3통, 주소 변경 완료 24시간 3회.
--    새 요청을 만들면 이전 대기 요청의 링크는 무효가 된다.
CREATE OR REPLACE FUNCTION public.request_email_change(
  p_user_id uuid, p_email text, p_token_hash text, p_ttl_minutes integer
) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_since timestamptz := now() - interval '24 hours';
  v_count integer;
  v_oldest timestamptz;
  v_last timestamptz;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(7201, pg_catalog.hashtext(p_user_id::text));
  PERFORM pg_catalog.pg_advisory_xact_lock(7202, pg_catalog.hashtext(lower(p_email)));

  SELECT count(*), min(created_at), max(created_at) INTO v_count, v_oldest, v_last
  FROM public.email_change_requests WHERE user_id = p_user_id AND created_at > v_since;
  IF v_last > now() - interval '60 seconds' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'cooldown',
      'retry_after', greatest(1, ceil(extract(epoch FROM v_last + interval '60 seconds' - now())))::integer);
  END IF;
  IF v_count >= 5 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'daily_limit',
      'retry_after', greatest(1, ceil(extract(epoch FROM v_oldest + interval '24 hours' - now())))::integer);
  END IF;

  SELECT count(*), min(confirmed_at) INTO v_count, v_oldest
  FROM public.email_change_requests WHERE user_id = p_user_id AND confirmed_at > v_since;
  IF v_count >= 3 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'daily_limit',
      'retry_after', greatest(1, ceil(extract(epoch FROM v_oldest + interval '24 hours' - now())))::integer);
  END IF;

  SELECT count(*), min(created_at) INTO v_count, v_oldest
  FROM public.email_change_requests WHERE lower(new_email) = lower(p_email) AND created_at > v_since;
  IF v_count >= 3 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'recipient_limit',
      'retry_after', greatest(1, ceil(extract(epoch FROM v_oldest + interval '24 hours' - now())))::integer);
  END IF;

  UPDATE public.email_change_requests SET canceled_at = now()
  WHERE user_id = p_user_id AND confirmed_at IS NULL AND canceled_at IS NULL;

  INSERT INTO public.email_change_requests (user_id, new_email, token_hash, expires_at)
  VALUES (p_user_id, p_email, p_token_hash, now() + make_interval(mins => p_ttl_minutes));
  RETURN jsonb_build_object('ok', true);
END $$;

-- 5) 인증 링크 확인. 링크 사용 처리와 수신 주소 변경이 함께 성공하거나 함께 취소된다.
--    같은 링크를 다시 눌렀고 주소가 이미 그 값이면 완료로 답한다(두 번 누름).
CREATE OR REPLACE FUNCTION public.confirm_email_change(p_token_hash text) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  r public.email_change_requests%ROWTYPE;
BEGIN
  SELECT * INTO r FROM public.email_change_requests WHERE token_hash = p_token_hash FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'invalid');
  END IF;
  IF r.confirmed_at IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM public.settings s WHERE s.user_id = r.user_id AND s.email = r.new_email) THEN
      RETURN jsonb_build_object('status', 'ok', 'email', r.new_email);
    END IF;
    RETURN jsonb_build_object('status', 'invalid');
  END IF;
  IF r.canceled_at IS NOT NULL THEN
    RETURN jsonb_build_object('status', 'invalid');
  END IF;
  IF r.expires_at <= now() THEN
    RETURN jsonb_build_object('status', 'expired');
  END IF;

  UPDATE public.settings SET email = r.new_email WHERE user_id = r.user_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'invalid');
  END IF;
  UPDATE public.email_change_requests SET confirmed_at = now() WHERE id = r.id;
  RETURN jsonb_build_object('status', 'ok', 'email', r.new_email);
END $$;

-- 6) 발송 1통을 집계에 올린다. p_max를 넘으면 올리지 않고 null을 돌려준다(보내지 말라는 뜻).
--    p_max가 null이면 막지 않고 세기만 한다. 성공하면 집계된 날짜를 돌려준다(되돌릴 때 사용).
CREATE OR REPLACE FUNCTION public.reserve_email_send(p_kind text, p_max integer) RETURNS date
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_day date := (now() AT TIME ZONE 'Asia/Seoul')::date;
BEGIN
  INSERT INTO public.email_send_daily (day) VALUES (v_day) ON CONFLICT (day) DO NOTHING;
  UPDATE public.email_send_daily d
  SET total = d.total + 1,
      by_kind = jsonb_set(d.by_kind, ARRAY[p_kind], to_jsonb(coalesce((d.by_kind ->> p_kind)::integer, 0) + 1))
  WHERE d.day = v_day AND (p_max IS NULL OR d.total < p_max);
  IF FOUND THEN
    RETURN v_day;
  END IF;
  UPDATE public.email_send_daily SET blocked = blocked + 1 WHERE day = v_day;
  RETURN NULL;
END $$;

-- 발송 서비스가 거절해 실제로 나가지 않은 1통을 집계에서 뺀다.
CREATE OR REPLACE FUNCTION public.release_email_send(p_day date, p_kind text) RETURNS void
LANGUAGE sql SET search_path = '' AS $$
  UPDATE public.email_send_daily d
  SET total = greatest(d.total - 1, 0),
      by_kind = jsonb_set(d.by_kind, ARRAY[p_kind], to_jsonb(greatest(coalesce((d.by_kind ->> p_kind)::integer, 0) - 1, 0)))
  WHERE d.day = p_day;
$$;

DO $$
DECLARE
  f regprocedure;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname IN ('request_email_change', 'confirm_email_change', 'reserve_email_send', 'release_email_send')
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
END $$;

-- 7) 회원이 DB API로 수신 주소를 직접 바꾸지 못하게 한다(인증 우회 차단).
--    오류를 내지 않고 기존 주소를 유지한다. 열어 둔 화면이 옛 주소를 함께 보내도 다른 설정은 저장된다.
--    설정 행을 처음 만들 때(가입)는 로그인 계정의 이메일로 정한다.
CREATE OR REPLACE FUNCTION public.guard_settings_email() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_email text;
BEGIN
  IF current_user NOT IN ('anon', 'authenticated') THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    NEW.email := OLD.email;
    RETURN NEW;
  END IF;
  -- 화면의 설정 저장은 upsert라 기존 회원도 INSERT로 들어온다 → 저장된 주소를 유지한다.
  SELECT s.email INTO v_email FROM public.settings s WHERE s.user_id = NEW.user_id LIMIT 1;
  IF NOT FOUND THEN
    v_email := auth.jwt() ->> 'email';
  END IF;
  NEW.email := v_email;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS guard_settings_email ON public.settings;
CREATE TRIGGER guard_settings_email
  BEFORE INSERT OR UPDATE ON public.settings
  FOR EACH ROW EXECUTE FUNCTION public.guard_settings_email();

COMMIT;

-- 확인: "결과"가 모두 OK면 정상.
SELECT '새 테이블 3개' AS 항목,
       CASE WHEN count(*) = 3 AND bool_and(relrowsecurity) THEN 'OK' ELSE '문제' END AS 결과
FROM pg_class WHERE relnamespace = 'public'::regnamespace
  AND relname IN ('email_change_requests', 'email_send_daily', 'ad_consent_notices')
UNION ALL
SELECT '회원이 새 테이블을 읽을 수 없음',
       CASE WHEN has_table_privilege('authenticated', 'public.email_change_requests', 'SELECT')
              OR has_table_privilege('authenticated', 'public.email_send_daily', 'SELECT')
              OR has_table_privilege('authenticated', 'public.ad_consent_notices', 'SELECT')
            THEN '문제' ELSE 'OK' END
UNION ALL
SELECT '새 함수 4개는 서버만 실행',
       CASE WHEN count(*) = 4 AND bool_and(has_function_privilege('service_role', oid, 'EXECUTE'))
              AND NOT bool_or(has_function_privilege('anon', oid, 'EXECUTE') OR has_function_privilege('authenticated', oid, 'EXECUTE'))
            THEN 'OK' ELSE '문제' END
FROM pg_proc WHERE pronamespace = 'public'::regnamespace
  AND proname IN ('request_email_change', 'confirm_email_change', 'reserve_email_send', 'release_email_send')
UNION ALL
SELECT '수신 주소 직접 변경 차단',
       CASE WHEN EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.settings'::regclass
                         AND tgname = 'guard_settings_email' AND tgenabled <> 'D') THEN 'OK' ELSE '문제' END;
