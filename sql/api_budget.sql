-- 보안 강화 4단계: 외부 API 비용 상한, 같은 영상의 중복 요약 방지.
-- 새 테이블과 함수만 추가하므로 지금 돌고 있는 코드와 기존 데이터에는 영향이 없다. 재실행 안전.
-- 되돌리기: sql/api_budget_rollback.sql

BEGIN;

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

COMMIT;
