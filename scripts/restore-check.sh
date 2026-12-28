#!/usr/bin/env bash
# 백업 복원 시험: 덤프를 빈 임시 DB에 복원하고 합격/불합격만 출력한다.
# 저장소가 공개라 로그도 공개된다. 행 내용·행 수·오류 원문은 절대 출력하지 않는다.
# 사용: restore-check.sh <backup.sql.gz> <백업시각 YYYYMMDDHHMM(UTC)>   (PSQL = 임시 DB용 psql 명령)
set -euo pipefail
DUMP=$1; STAMP=$2; PSQL=${PSQL:?}; DB=restore_check
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT; chmod 700 "$W"
q() { $PSQL -d "$DB" -X -At -v VERBOSITY=sqlstate -c "$1" </dev/null 2>/dev/null || echo ERR; }
FAIL=0; bad() { echo "✗ $1"; FAIL=1; }; ok() { echo "✓ $1"; }

gzip -t "$DUMP" 2>/dev/null && ok "압축 파일 정상" || { bad "압축 파일 손상"; exit 1; }
gzip -dc "$DUMP" > "$W/d.sql"
grep -q '^-- PostgreSQL database dump complete' "$W/d.sql" && ok "덤프가 끝까지 기록됨" || bad "덤프가 중간에 끊김"

# 덤프 안의 표별 행 수와 구조 개수 (데이터 구간은 구조 집계에서 제외)
awk -v C="$W/copy.txt" -v S="$W/ddl.sql" '
  c { if ($0=="\\.") { print t "\t" n > C; c=0 } else n++; next }
  /^COPY .* FROM stdin;$/ { t=$2; n=0; c=1; next }
  { print > S }' "$W/d.sql"
touch "$W/copy.txt"

$PSQL -d postgres -X -q -v VERBOSITY=sqlstate -c "CREATE DATABASE $DB TEMPLATE template0" >/dev/null 2>&1
# OPEN_DEFAULTS=1: 새 Supabase 프로젝트처럼 새 표를 자동으로 공개하는 기본 권한이 켜진 곳에 복원하는 상황
if [ "${OPEN_DEFAULTS:-}" = 1 ]; then
  for k in TABLES FUNCTIONS SEQUENCES; do
    $PSQL -d "$DB" -X -q -v ON_ERROR_STOP=1 -c "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON $k TO anon, authenticated, service_role" </dev/null >/dev/null 2>&1; done
fi
# 오류 원문에는 회원 정보가 섞일 수 있어 SQLSTATE와 줄 번호만 받는다
$PSQL -d "$DB" -X -q -v ON_ERROR_STOP=0 -v VERBOSITY=sqlstate -f - < "$W/d.sql" >/dev/null 2> "$W/err.txt" || true

# 새 pg_dump가 넣는 \restrict·\unrestrict는 psql 안전장치 표시일 뿐이라, 이를 모르는 이전 psql의 안내는 뺀다
RS=$(grep -cE 'invalid command \\(un)?restrict$' "$W/err.txt" || true); [ "$RS" = 0 ] || echo "  참고: psql 안전장치 표시(\restrict) ${RS}줄은 건너뜀"
sed -i -E '/invalid command \\(un)?restrict$/d' "$W/err.txt"
grep -oE '^(psql:)?<stdin>:[0-9]+: (ERROR|FATAL):  [0-9A-Z]{5}|^(ERROR|FATAL):  [0-9A-Z]{5}' "$W/err.txt" > "$W/e2.txt" || true
E=$(grep -c . "$W/e2.txt" || true); OTHER=$(( $(grep -cE 'ERROR|FATAL|invalid command' "$W/err.txt" || true) - E ))
if [ "$E" = 0 ] && [ "$OTHER" = 0 ]; then ok "복원 오류 없음"; else
  echo "! 복원 오류 ${E}건 (기타 ${OTHER}건). 코드와 대상 객체:"
  while read -r l; do
    n=$(echo "$l" | sed -nE 's/.*<stdin>:([0-9]+):.*/\1/p'); code=${l##* }
    obj=""; [ -n "$n" ] && obj=$(head -n "$n" "$W/d.sql" | grep -E '^-- (Data for )?Name: .*; Type: .*; Schema: ' | tail -1 | cut -c1-140)
    echo "  $code $obj"
  done < "$W/e2.txt" > "$W/e3.txt"; sort "$W/e3.txt" | uniq -c | head -60
  if grep -qE 'Schema: (public|auth);|Name: (public|auth);' "$W/e3.txt" || [ "$OTHER" != 0 ]; then bad "회원·서비스 데이터 영역에서 복원 오류"; else echo "! 오류는 모두 Supabase 내부 영역"; fi
fi

# 표별 행 수 대조: 결과는 일치 여부만 출력
T=0; M=0
while IFS=$'\t' read -r t n; do
  T=$((T+1)); r=$(q "SELECT count(*) FROM $t")
  if [ "$r" = "$n" ]; then M=$((M+1)); else case $t in
    public.*|auth.users|auth.identities) bad "행 수 불일치: $t";; *) echo "! 행 수 불일치(Supabase 내부 표): $t";; esac; fi
done < "$W/copy.txt"
[ "$T" -gt 0 ] && echo "  표 ${T}개 중 ${M}개 행 수 일치" || bad "데이터가 든 표가 없음"

for t in public.profiles public.settings public.channels public.videos public.digests public.video_summaries auth.users; do
  [ "$(q "SELECT EXISTS(SELECT 1 FROM $t)")" = t ] && ok "데이터 있음: $t" || bad "비었거나 없음: $t"; done

cmp() { local a b; a=$(grep -cE "$2" "$W/ddl.sql" || true); b=$(q "$3"); [ "$a" = "$b" ] && ok "$1 일치 ($a)" || bad "$1 불일치 (덤프 $a, 복원 $b)"; }
cmp "public 표" '^CREATE (UNLOGGED )?TABLE public\.' "SELECT count(*) FROM pg_tables WHERE schemaname='public'"
cmp "public 접근 규칙(RLS 정책)" '^CREATE POLICY .* ON public\.' "SELECT count(*) FROM pg_policies WHERE schemaname='public'"
cmp "public RLS 켜진 표" '^ALTER TABLE public\..* ENABLE ROW LEVEL SECURITY;' "SELECT count(*) FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind='r' AND relrowsecurity"
cmp "public 함수" '^CREATE FUNCTION public\.' "SELECT count(*) FROM pg_proc p WHERE pronamespace='public'::regnamespace AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid=p.oid AND d.deptype='e')"
cmp "public 외래 키" '^    ADD CONSTRAINT .* FOREIGN KEY .* REFERENCES (public|auth)\.' "SELECT count(*) FROM pg_constraint WHERE contype='f' AND connamespace IN ('public'::regnamespace,'auth'::regnamespace)"
cmp "트리거(public·auth)" '^CREATE TRIGGER .* ON (public|auth)\.' "SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid WHERE NOT tgisinternal AND c.relnamespace IN ('public'::regnamespace,'auth'::regnamespace)"

[ "$(q "SELECT max(created_at) BETWEEN to_timestamp('$STAMP','YYYYMMDDHH24MI') - interval '48 hours' AND to_timestamp('$STAMP','YYYYMMDDHH24MI') + interval '1 hour' FROM public.videos")" = t ] \
  && ok "최신 영상 기록이 백업 시각 48시간 이내" || bad "최신 영상 기록이 백업 시각과 동떨어짐"
G=$(grep -cE '^(GRANT|REVOKE) ' "$W/ddl.sql" || true); [ "$G" -gt 0 ] && ok "접근 권한(GRANT/REVOKE)이 백업에 포함됨" || echo "! 접근 권한(GRANT/REVOKE)이 백업에 없음"
yes() { [ "$(q "$2")" = t ] && ok "$1" || bad "$1: 아니오"; }
PUB="relnamespace='public'::regnamespace AND relkind IN ('r','p')"
SRV="$PUB AND relname NOT IN ('profiles','settings','categories','channels','digests')"
yes "public 모든 표의 RLS가 켜짐" "SELECT count(*)>0 AND bool_and(relrowsecurity) FROM pg_class WHERE $PUB"
yes "서버 전용 표를 비로그인·회원이 읽거나 쓸 수 없음" "SELECT count(*)>0 AND NOT bool_or(has_table_privilege(r,oid,'SELECT,INSERT,UPDATE,DELETE')) FROM pg_class, unnest(ARRAY['anon','authenticated']) r WHERE $SRV"
yes "회원이 자기 요금제를 바꿀 수 없음" "SELECT NOT has_column_privilege('authenticated','public.profiles','plan','UPDATE')"
yes "회원이 자기 프로필은 읽을 수 있음" "SELECT has_table_privilege('authenticated','public.profiles','SELECT')"
yes "서버가 모든 표를 읽고 쓸 수 있음" "SELECT bool_and(has_table_privilege('service_role',oid,'SELECT') AND has_table_privilege('service_role',oid,'INSERT') AND has_table_privilege('service_role',oid,'UPDATE')) FROM pg_class WHERE $PUB"
yes "서버 전용 함수를 비로그인·회원이 실행할 수 없음" "SELECT count(*)>0 AND NOT bool_or(has_function_privilege(r,oid,'EXECUTE')) FROM pg_proc, unnest(ARRAY['anon','authenticated']) r WHERE pronamespace='public'::regnamespace AND proname IN ('consume_rate_limit','add_channel','reserve_api_budget','bump_security_counters','claim_security_alert')"
$PSQL -d postgres -X -q -c "DROP DATABASE $DB WITH (FORCE)" </dev/null >/dev/null 2>&1 || true
[ "$FAIL" = 0 ] && echo "결과: 합격" || { echo "결과: 불합격"; exit 1; }
