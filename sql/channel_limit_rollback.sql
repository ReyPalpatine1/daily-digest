-- sql/channel_limit.sql 되돌리기. 새 코드가 돌고 있을 때 실행해도 채널 추가는 이전 방식으로 계속된다. 재실행 안전.
DROP FUNCTION IF EXISTS public.add_channel(uuid, text, text, text, text, uuid, integer, integer, integer);
