BEGIN;

CREATE TABLE meet_results (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  meet_date DATE NOT NULL,
  federation TEXT NOT NULL CHECK (federation IN ('CPA', 'IPF', 'IPL', 'WP')),
  weight_class TEXT NOT NULL,
  bodyweight_kg NUMERIC(5,2) NOT NULL CHECK (bodyweight_kg > 0),
  equipment TEXT NOT NULL DEFAULT 'raw' CHECK (equipment IN ('raw', 'equipped')),
  entry_mode TEXT NOT NULL CHECK (entry_mode IN ('best', 'attempts')),
  lights_recorded BOOLEAN NOT NULL,
  place INTEGER CHECK (place > 0),
  squat_best_kg NUMERIC(5,2),
  bench_best_kg NUMERIC(5,2),
  deadlift_best_kg NUMERIC(5,2),
  total_kg NUMERIC(6,2),
  gl_points NUMERIC(6,2),
  from_target BOOLEAN NOT NULL DEFAULT false,
  one_rm_prompt_resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX meet_results_student_date ON meet_results (student_id, meet_date DESC);

CREATE TABLE meet_result_attempts (
  meet_result_id UUID NOT NULL REFERENCES meet_results(id) ON DELETE CASCADE,
  lift TEXT NOT NULL CHECK (lift IN ('squat', 'bench', 'deadlift')),
  attempt_no SMALLINT NOT NULL CHECK (attempt_no BETWEEN 1 AND 3),
  weight_kg NUMERIC(5,2) CHECK (weight_kg > 0 AND weight_kg <= 600),
  lights TEXT CHECK (lights ~ '^[wr]{3}$'),
  good BOOLEAN,
  PRIMARY KEY (meet_result_id, lift, attempt_no)
);

COMMIT;
