-- 보안 강화 7단계: 채널 등록 한도와 중복을 DB에서 한 번에 검증한다.
-- 새 함수만 추가하고 기존 채널은 바꾸지 않는다. 재실행 안전.
-- 되돌리기: sql/channel_limit_rollback.sql

BEGIN;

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
