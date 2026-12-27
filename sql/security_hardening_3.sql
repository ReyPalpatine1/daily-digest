-- 보안 보완 추가 — hardening_1의 목록에서 빠진 서버 전용 테이블(예: telegram_link_codes)까지 전수 처리.
-- 회원이 직접 쓰는 5개 테이블만 빼고, public의 모든 테이블에서 anon·authenticated 권한을 회수한다.
-- 재실행 안전. 데이터는 바꾸지 않는다.
DO $$ DECLARE t text; BEGIN
  FOR t IN SELECT relname FROM pg_class
    WHERE relnamespace='public'::regnamespace AND relkind IN ('r','p')
      AND relname NOT IN ('profiles','settings','categories','channels','digests')
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated', t);
  END LOOP;
END $$;

SELECT '비로그인·회원이 읽을 수 있는 서버 전용 테이블' AS 항목,
  coalesce(string_agg(relname, ', '), '없음 → OK') AS 결과
FROM pg_class
WHERE relnamespace='public'::regnamespace AND relkind IN ('r','p')
  AND relname NOT IN ('profiles','settings','categories','channels','digests')
  AND (has_table_privilege('anon', oid, 'SELECT') OR has_table_privilege('authenticated', oid, 'SELECT'));
