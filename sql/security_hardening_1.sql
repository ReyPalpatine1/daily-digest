-- 보안 강화 1단계 — 지금 바로 실행 가능(현재 배포된 코드와 호환).
-- Supabase SQL Editor에 전체를 붙여넣고 실행하세요. 재실행해도 안전합니다. 데이터는 바꾸지 않습니다.
--
-- 배경: 브라우저에 공개되는 anon 키와 로그인 토큰만 있으면 누구나 화면을 거치지 않고
--       Supabase API를 직접 부를 수 있다. RLS 정책은 "어느 행"만 정하고 "어느 컬럼"은 정하지 않으므로
--       본인 행의 요금제·만료일 같은 값은 컬럼 권한으로 따로 막아야 한다.

BEGIN;

-- 1) 회원이 직접 읽고 쓰는 테이블 5개: 본인 행만. 기존 정책이 넓더라도 RESTRICTIVE라 함께 만족해야 한다.
ALTER TABLE public.profiles   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.settings   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.channels   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.digests    ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  t text;
  k text;
BEGIN
  FOREACH t IN ARRAY ARRAY['profiles', 'settings', 'categories', 'channels', 'digests'] LOOP
    k := CASE WHEN t = 'profiles' THEN 'id' ELSE 'user_id' END;
    EXECUTE format('DROP POLICY IF EXISTS sec_own_allow ON public.%I', t);
    EXECUTE format('DROP POLICY IF EXISTS sec_own_only ON public.%I', t);
    EXECUTE format(
      'CREATE POLICY sec_own_allow ON public.%I FOR ALL TO authenticated USING (%I = (SELECT auth.uid())) WITH CHECK (%I = (SELECT auth.uid()))',
      t, k, k);
    EXECUTE format(
      'CREATE POLICY sec_own_only ON public.%I AS RESTRICTIVE FOR ALL TO anon, authenticated USING (%I = (SELECT auth.uid())) WITH CHECK (%I = (SELECT auth.uid()))',
      t, k, k);
  END LOOP;
END $$;

-- 2) profiles: 요금제·만료일·체험·동의·이메일 등은 서버만 바꾼다.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.profiles FROM PUBLIC, anon, authenticated;
GRANT INSERT (id, name, email, plan) ON public.profiles TO authenticated;
GRANT UPDATE (last_active_at, trial_ending_popup_seen_at, trial_ended_popup_seen_at,
              signup_source, signup_ref_token) ON public.profiles TO authenticated;

-- 가입 때 만드는 행은 무료 요금제 + 로그인한 본인 이메일이어야 한다.
DROP POLICY IF EXISTS sec_insert_free ON public.profiles;
CREATE POLICY sec_insert_free ON public.profiles AS RESTRICTIVE FOR INSERT TO authenticated
  WITH CHECK (
    plan = 'free'
    AND lower(coalesce(email, '')) = lower(coalesce((SELECT auth.jwt()) ->> 'email', ''))
  );

-- 3) digests: 회원은 읽음 표시만 바꾼다(기록 추가·본문 수정·삭제는 서버만).
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.digests FROM PUBLIC, anon, authenticated;
GRANT UPDATE (is_read) ON public.digests TO authenticated;

-- 4) settings: 텔레그램 대화방 번호는 서버(연결 코드 확인)만 새로 넣는다. 회원은 비우기(연결 해제)만 가능.
CREATE OR REPLACE FUNCTION public.guard_settings_telegram()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF current_user NOT IN ('anon', 'authenticated') OR NEW.telegram_chat_id IS NULL THEN
    RETURN NEW;
  END IF;
  -- 화면의 설정 저장은 upsert라 기존 값이 INSERT로도 들어온다 → 이미 저장된 값과 같으면 허용.
  IF EXISTS (
    SELECT 1 FROM public.settings s
    WHERE s.user_id = NEW.user_id AND s.telegram_chat_id::text = NEW.telegram_chat_id::text
  ) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'telegram_chat_id can only be set by the server' USING ERRCODE = '42501';
END $$;

DROP TRIGGER IF EXISTS guard_settings_telegram ON public.settings;
CREATE TRIGGER guard_settings_telegram
  BEFORE INSERT OR UPDATE ON public.settings
  FOR EACH ROW EXECUTE FUNCTION public.guard_settings_telegram();

-- 5) 서버 전용 테이블: RLS를 켜고 공개 권한을 모두 회수한다(서버는 service_role이라 영향 없음).
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'ad_clicks', 'admin_alert_settings', 'api_usage', 'billing_keys', 'channel_fetch_state',
    'email_logs', 'error_log', 'expenses', 'feedback', 'payments', 'payments_archive', 'send_log',
    'share_reports', 'share_views', 'shared_summaries', 'trial_history', 'video_summaries', 'videos'
  ] LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
      EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated', t);
    END IF;
  END LOOP;
END $$;

-- 6) 서버 전용 함수(RPC): 회원·비로그인 호출을 막는다.
DO $$
DECLARE
  f regprocedure;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND (p.proname LIKE 'admin\_%' OR p.proname IN ('delete_old_digests', 'increment_api_usage'))
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
END $$;

COMMIT;

-- 확인: "결과"가 모두 OK면 정상.
SELECT '회원이 요금제를 직접 바꿀 수 없음' AS 항목,
       CASE WHEN has_column_privilege('authenticated', 'public.profiles', 'plan', 'UPDATE') THEN '문제' ELSE 'OK' END AS 결과
UNION ALL
SELECT 'RLS가 꺼진 테이블 없음',
       coalesce('문제: ' || string_agg(relname, ', '), 'OK')
FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p') AND NOT relrowsecurity
UNION ALL
SELECT '비로그인(anon)이 읽을 수 있는 서버 전용 테이블 없음',
       coalesce('문제: ' || string_agg(relname, ', '), 'OK')
FROM pg_class
WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p')
  AND relname NOT IN ('profiles', 'settings', 'categories', 'channels', 'digests')
  AND has_table_privilege('anon', oid, 'SELECT');
