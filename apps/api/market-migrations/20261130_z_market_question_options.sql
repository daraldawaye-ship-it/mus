-- Preserve binary and three-choice questions without fabricated distractors.
ALTER TABLE market_question_content DROP CONSTRAINT IF EXISTS market_question_content_options_check;
ALTER TABLE market_question_content ADD CONSTRAINT market_question_content_options_check
 CHECK(jsonb_typeof(options)='array' AND jsonb_array_length(options) BETWEEN 2 AND 4 AND correct_answer<=jsonb_array_length(options));
