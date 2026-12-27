-- 회원별 시간대 (발송 시간·하루의 기준)
-- Supabase SQL Editor에서 실행하세요. ★ 코드 배포(main 합치기) 전에 먼저 실행할 것.
-- 컬럼 추가만 하므로 지금 운영 중인 코드에는 영향이 없습니다. 여러 번 실행해도 안전합니다.

-- 1) 회원 설정: IANA 시간대 이름(예: 'America/New_York'). 기존 회원은 한국 시간 그대로.
ALTER TABLE settings
  ADD COLUMN IF NOT EXISTS timezone TEXT NOT NULL DEFAULT 'Asia/Seoul';

-- 2) 발송 장부: send_date가 어느 시간대의 날짜인지. 기존 기록은 모두 한국 날짜.
--    회원이 시간대를 바꾼 직후 영상이 빠지거나 겹치지 않게 하는 데 씁니다.
ALTER TABLE send_log
  ADD COLUMN IF NOT EXISTS timezone TEXT NOT NULL DEFAULT 'Asia/Seoul';
