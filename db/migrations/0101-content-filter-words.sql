CREATE TABLE IF NOT EXISTS coach_review_words (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), word TEXT NOT NULL UNIQUE CHECK (length(word) BETWEEN 1 AND 100));
