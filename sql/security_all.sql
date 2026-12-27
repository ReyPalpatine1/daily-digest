-- 보안 강화 2~7단계 통합 SQL.
-- ★ PR 병합 "전에" 실행한다. Supabase SQL Editor에 전체를 붙여넣고 한 번 실행한다.
--   이미 실행한 단계가 있어도 다시 실행해도 안전하다. 한 단계라도 실패하면 아무것도 바뀌지 않는다.
-- 맨 아래 표의 "결과"가 모두 OK면 정상.
-- 단계별 원본과 되돌리기: sql/ 폴더의 같은 이름 파일과 *_rollback.sql

BEGIN;

-- ═══ 2단계 이메일 (email_abuse_guard.sql) ═══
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

-- ═══ 3단계 요청 제한 (rate_limit.sql) ═══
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

-- ═══ 4단계 외부 API 비용 (api_budget.sql) ═══
-- 서비스별 일·월 사용량. period는 '2026-12-27'(하루) 또는 '2026-12'(한 달).
-- used 단위: gemini는 100만분의 1달러, 나머지는 호출(크레딧) 수.
CREATE TABLE IF NOT EXISTS public.api_budget_usage (
  service       text     NOT NULL,
  period        text     NOT NULL,
  used          bigint   NOT NULL DEFAULT 0,
  blocked       integer  NOT NULL DEFAULT 0,
  alerted_level smallint NOT NULL DEFAULT 0,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (service, period)
);

-- 지금 요약 중인 영상과, 실패·보류된 영상의 자막(다시 시도할 때 자막 API를 또 부르지 않는다).
CREATE TABLE IF NOT EXISTS public.summary_jobs (
  video_id     text NOT NULL,
  locale       text NOT NULL,
  token        uuid,
  locked_until timestamptz,
  transcript   text,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (video_id, locale)
);

ALTER TABLE public.api_budget_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.summary_jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.api_budget_usage, public.summary_jobs FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.api_budget_usage, public.summary_jobs TO service_role;

-- 호출 전에 사용량을 선점한다. 날짜를 돌려주면 허용, NULL이면 상한이라 거부.
-- 상한이 NULL이면 막지 않고 세기만 한다. 동시 요청은 하루 행의 잠금으로 차례로 처리한다.
CREATE OR REPLACE FUNCTION public.reserve_api_budget(
  p_service text, p_amount bigint, p_day_limit bigint, p_month_limit bigint, p_time_zone text DEFAULT 'Asia/Seoul'
) RETURNS text
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_day   text := to_char(clock_timestamp() AT TIME ZONE p_time_zone, 'YYYY-MM-DD');
  v_month text := left(v_day, 7);
  v_day_used bigint;
  v_month_used bigint;
BEGIN
  INSERT INTO public.api_budget_usage (service, period) VALUES (p_service, v_day) ON CONFLICT DO NOTHING;
  INSERT INTO public.api_budget_usage (service, period) VALUES (p_service, v_month) ON CONFLICT DO NOTHING;
  SELECT used INTO v_day_used   FROM public.api_budget_usage WHERE service = p_service AND period = v_day FOR UPDATE;
  SELECT used INTO v_month_used FROM public.api_budget_usage WHERE service = p_service AND period = v_month FOR UPDATE;

  IF v_day_used + p_amount > p_day_limit THEN
    UPDATE public.api_budget_usage SET blocked = blocked + 1, updated_at = now() WHERE service = p_service AND period = v_day;
    RETURN NULL;
  END IF;
  IF v_month_used + p_amount > p_month_limit THEN
    UPDATE public.api_budget_usage SET blocked = blocked + 1, updated_at = now() WHERE service = p_service AND period = v_month;
    RETURN NULL;
  END IF;

  UPDATE public.api_budget_usage SET used = used + p_amount, updated_at = now()
   WHERE service = p_service AND period IN (v_day, v_month);
  RETURN v_day;
END $$;

-- 선점한 양과 실제 사용량의 차이를 반영한다(선점한 날짜 기준).
CREATE OR REPLACE FUNCTION public.settle_api_budget(p_service text, p_day text, p_delta bigint) RETURNS void
LANGUAGE sql SET search_path = '' AS $$
  UPDATE public.api_budget_usage SET used = greatest(0, used + p_delta), updated_at = now()
   WHERE service = p_service AND period = p_day;
  UPDATE public.api_budget_usage SET used = greatest(0, used + p_delta), updated_at = now()
   WHERE service = p_service AND period = left(p_day, 7);
$$;

-- 여러 번 부른 호출을 한 번에 기록한다(관리자 사용량 통계용, increment_api_usage의 묶음판).
CREATE OR REPLACE FUNCTION public.add_api_calls(p_user_id uuid, p_service text, p_date date, p_calls integer) RETURNS void
LANGUAGE sql SET search_path = '' AS $$
  INSERT INTO public.api_usage AS u (user_id, service, date, api_calls) VALUES (p_user_id, p_service, p_date, p_calls)
  ON CONFLICT (user_id, date, service) DO UPDATE SET api_calls = u.api_calls + p_calls, updated_at = now();
$$;

-- 영상 요약을 선점한다. state: ok(진행, 저장해 둔 자막이 있으면 함께) / busy(다른 작업이 요약 중) / done(이미 요약 있음).
CREATE OR REPLACE FUNCTION public.claim_summary_job(p_video_id text, p_locale text, p_token uuid, p_seconds integer) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_transcript text;
BEGIN
  INSERT INTO public.summary_jobs AS j (video_id, locale, token, locked_until)
  VALUES (p_video_id, p_locale, p_token, clock_timestamp() + make_interval(secs => p_seconds))
  ON CONFLICT (video_id, locale) DO UPDATE
    SET token = excluded.token, locked_until = excluded.locked_until, updated_at = now()
    WHERE j.locked_until IS NULL OR j.locked_until < clock_timestamp()
  RETURNING j.transcript INTO v_transcript;
  IF NOT FOUND THEN RETURN jsonb_build_object('state', 'busy'); END IF;

  IF EXISTS (SELECT 1 FROM public.video_summaries s WHERE s.video_id = p_video_id AND s.locale = p_locale) THEN
    DELETE FROM public.summary_jobs WHERE video_id = p_video_id AND locale = p_locale;
    RETURN jsonb_build_object('state', 'done');
  END IF;
  RETURN jsonb_build_object('state', 'ok', 'transcript', v_transcript);
END $$;

-- 선점을 푼다. 자막을 넘기면 다음 시도에 쓰도록 남기고, NULL이면 행을 지운다.
CREATE OR REPLACE FUNCTION public.finish_summary_job(p_video_id text, p_locale text, p_token uuid, p_transcript text) RETURNS void
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF p_transcript IS NULL THEN
    DELETE FROM public.summary_jobs WHERE video_id = p_video_id AND locale = p_locale AND token = p_token;
  ELSE
    UPDATE public.summary_jobs SET locked_until = NULL, transcript = p_transcript, updated_at = now()
     WHERE video_id = p_video_id AND locale = p_locale AND token = p_token;
  END IF;
END $$;

REVOKE EXECUTE ON FUNCTION public.reserve_api_budget(text, bigint, bigint, bigint, text),
  public.settle_api_budget(text, text, bigint), public.add_api_calls(uuid, text, date, integer), public.claim_summary_job(text, text, uuid, integer),
  public.finish_summary_job(text, text, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_api_budget(text, bigint, bigint, bigint, text),
  public.settle_api_budget(text, text, bigint), public.add_api_calls(uuid, text, date, integer), public.claim_summary_job(text, text, uuid, integer),
  public.finish_summary_job(text, text, uuid, text) TO service_role;

-- ═══ 6단계 이상 행동 감지 (security_watch.sql) ═══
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

-- ═══ 7단계 채널 한도 (channel_limit.sql) ═══
-- 회원 행을 잠근 뒤 활성 채널 수를 세고 추가한다. 동시에 여러 번 요청해도 한도를 넘지 않는다.
-- 한도 숫자는 서버(lib/channel-limit.ts)가 넘기고, 플랜과 광고 동의 여부는 DB 값으로 판정한다.
-- status: ok(channel 포함) / limit(limit·pro 포함) / duplicate
CREATE OR REPLACE FUNCTION public.add_channel(
  p_user_id uuid, p_url text, p_channel_id text, p_alias text, p_emoji text, p_category_id uuid,
  p_free_limit integer, p_consent_bonus integer, p_pro_limit integer
) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_pro boolean;
  v_limit integer;
  v_channel public.channels;
BEGIN
  SELECT p.plan = 'vip' OR (p.plan = 'pro' AND (p.plan_expires_at IS NULL OR p.plan_expires_at > now())),
         p_free_limit + CASE WHEN p.ad_consent THEN p_consent_bonus ELSE 0 END
    INTO v_pro, v_limit
    FROM public.profiles p WHERE p.id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'no_profile'; END IF;
  v_pro := coalesce(v_pro, false);
  IF v_pro THEN v_limit := p_pro_limit; END IF;

  IF EXISTS (SELECT 1 FROM public.channels c WHERE c.user_id = p_user_id AND c.channel_id = p_channel_id) THEN
    RETURN jsonb_build_object('status', 'duplicate');
  END IF;
  IF (SELECT count(*) FROM public.channels c WHERE c.user_id = p_user_id AND c.is_active IS NOT FALSE) >= v_limit THEN
    RETURN jsonb_build_object('status', 'limit', 'limit', v_limit, 'pro', v_pro);
  END IF;

  INSERT INTO public.channels (user_id, url, channel_id, alias, emoji, category_id, is_active)
  VALUES (p_user_id, p_url, p_channel_id, p_alias, p_emoji, p_category_id, true)
  RETURNING * INTO v_channel;
  RETURN jsonb_build_object('status', 'ok', 'channel', to_jsonb(v_channel));
END $$;

REVOKE EXECUTE ON FUNCTION public.add_channel(uuid, text, text, text, text, uuid, integer, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.add_channel(uuid, text, text, text, text, uuid, integer, integer, integer) TO service_role;

COMMIT;

-- ═══ 확인 ═══
WITH fn(step, sig) AS (VALUES
  (2, 'request_email_change'), (2, 'confirm_email_change'), (2, 'reserve_email_send'), (2, 'release_email_send'),
  (3, 'consume_rate_limit'),
  (4, 'reserve_api_budget'), (4, 'settle_api_budget'), (4, 'add_api_calls'), (4, 'claim_summary_job'), (4, 'finish_summary_job'),
  (6, 'bump_security_counters'), (6, 'claim_security_alert'),
  (7, 'add_channel')
), tb(step, name) AS (VALUES
  (2, 'email_change_requests'), (2, 'email_send_daily'), (2, 'ad_consent_notices'),
  (3, 'rate_limits'), (4, 'api_budget_usage'), (4, 'summary_jobs'), (6, 'security_counters'), (6, 'security_alerts')
), checks(step, item, ok) AS (
  SELECT fn.step, '함수는 서버만 실행', bool_and(p.oid IS NOT NULL
         AND has_function_privilege('service_role', p.oid, 'EXECUTE')
         AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
         AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE'))
    FROM fn LEFT JOIN pg_proc p ON p.proname = fn.sig AND p.pronamespace = 'public'::regnamespace GROUP BY fn.step
  UNION ALL
  SELECT tb.step, '테이블은 서버만 접근', bool_and(c.oid IS NOT NULL AND c.relrowsecurity
         AND NOT has_table_privilege('anon', c.oid, 'SELECT') AND NOT has_table_privilege('authenticated', c.oid, 'SELECT'))
    FROM tb LEFT JOIN pg_class c ON c.relname = tb.name AND c.relnamespace = 'public'::regnamespace GROUP BY tb.step
  UNION ALL
  SELECT 2, '수신 주소 직접 변경 차단', EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.settings'::regclass
         AND tgname = 'guard_settings_email' AND tgenabled <> 'D')
)
SELECT step || '단계' AS 단계, item AS 항목, CASE WHEN ok THEN 'OK' ELSE '문제' END AS 결과 FROM checks ORDER BY step, item;
