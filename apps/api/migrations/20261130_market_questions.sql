-- Keep answer keys outside public market card data.
ALTER TABLE medicine_market_cards DROP CONSTRAINT IF EXISTS medicine_market_cards_kind_check;
ALTER TABLE medicine_market_cards ADD CONSTRAINT medicine_market_cards_kind_check
 CHECK (kind IN ('medicine','composition','scientific-name','dosage-form','pharmacy',
 'wholesaler','agent','manufacturer','doctor','hospital','clinic','college','prescription','drug-classification','question'));
CREATE TABLE market_question_content (
 card_id integer PRIMARY KEY REFERENCES medicine_market_cards(id),
 options jsonb NOT NULL CHECK(jsonb_typeof(options)='array' AND jsonb_array_length(options)=4),
 correct_answer smallint NOT NULL CHECK(correct_answer BETWEEN 1 AND 4),
 explanation text NOT NULL DEFAULT '',
 source text NOT NULL DEFAULT '',
 revision integer NOT NULL DEFAULT 1 CHECK(revision>0)
);
CREATE TABLE market_question_links (
 question_id integer NOT NULL REFERENCES market_question_content(card_id),
 target_id integer NOT NULL REFERENCES medicine_market_cards(id),
 PRIMARY KEY(question_id,target_id), CHECK(question_id<>target_id)
);
CREATE INDEX market_question_links_target ON market_question_links(target_id,question_id);
CREATE TABLE market_question_answers (
 question_id integer NOT NULL REFERENCES market_question_content(card_id),
 user_id integer NOT NULL REFERENCES users(id),
 revision integer NOT NULL,
 selected smallint NOT NULL CHECK(selected BETWEEN 1 AND 4),
 correct boolean NOT NULL,
 correct_answer smallint NOT NULL CHECK(correct_answer BETWEEN 1 AND 4),
 correct_text text NOT NULL,
 selected_text text NOT NULL,
 explanation text NOT NULL,
 source text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(question_id,user_id)
);
