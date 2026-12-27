-- 현재 상태 점검(읽기 전용, 아무것도 바꾸지 않음). 결과를 그대로 복사해 주세요. 개인정보는 나오지 않습니다.
SELECT '요금제 직접 변경 가능' AS 항목, has_column_privilege('authenticated','public.profiles','plan','UPDATE')::text AS 값
UNION ALL SELECT 'RLS 꺼짐', coalesce(string_agg(relname, ', '), '없음') FROM pg_class
  WHERE relnamespace='public'::regnamespace AND relkind IN ('r','p') AND NOT relrowsecurity
UNION ALL SELECT '정책: ' || tablename || ' / ' || policyname,
  concat_ws(' | ', cmd, permissive, roles::text, 'USING ' || qual, 'CHECK ' || with_check) FROM pg_policies WHERE schemaname='public'
UNION ALL SELECT 'profiles·settings 트리거: ' || tgname, tgrelid::regclass::text FROM pg_trigger
  WHERE NOT tgisinternal AND tgrelid IN ('public.profiles'::regclass, 'public.settings'::regclass)
UNION ALL SELECT '비로그인 실행 가능 함수', coalesce(string_agg(p.proname || CASE WHEN prosecdef THEN '(definer)' ELSE '' END, ', '), '없음')
  FROM pg_proc p WHERE pronamespace='public'::regnamespace AND has_function_privilege('anon', p.oid, 'EXECUTE');
