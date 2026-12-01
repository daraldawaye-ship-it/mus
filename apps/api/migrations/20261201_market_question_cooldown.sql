-- A singleton policy for all market cards, independent of company controls.
CREATE TABLE market_question_control (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  repeat_days smallint NOT NULL DEFAULT 7 CHECK (repeat_days BETWEEN 1 AND 365),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0)
);
INSERT INTO market_question_control DEFAULT VALUES;

-- Existing rows remain the latest response and count once in result statistics.
-- A new attempt moves the previous snapshot here, without rewriting that attempt.
CREATE TABLE market_question_answer_history (
  LIKE market_question_answers INCLUDING DEFAULTS INCLUDING CONSTRAINTS,
  PRIMARY KEY (question_id, user_id, created_at)
);
