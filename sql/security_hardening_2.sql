-- 보안 강화 2단계 — 보완 PR이 배포된 뒤에 실행하세요.
-- (먼저 실행하면 이전 코드의 채널 추가가 막힙니다. 재실행해도 안전합니다.)
--
-- 회원이 DB에 채널을 직접 넣거나 is_active를 켜서 요금제별 채널 수 제한을 건너뛰지 못하게 한다.
-- 채널 추가는 /api/channels(서버)만 하고, 회원은 화면에서 쓰는 컬럼만 수정·삭제할 수 있다.

BEGIN;
REVOKE INSERT, UPDATE, TRUNCATE ON public.channels FROM PUBLIC, anon, authenticated;
GRANT UPDATE (alias, emoji, url, channel_id, category_id) ON public.channels TO authenticated;
COMMIT;

SELECT CASE
  WHEN has_table_privilege('authenticated', 'public.channels', 'INSERT')
    OR has_column_privilege('authenticated', 'public.channels', 'is_active', 'UPDATE') THEN '문제' ELSE 'OK'
END AS 결과;
