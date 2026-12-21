BEGIN;
SET search_path TO public;

ALTER TABLE plan_sets ADD COLUMN top_set_drop_kg NUMERIC(5,1);

ALTER TABLE plan_sets ADD CONSTRAINT plan_sets_top_set_drop_kg_check CHECK (
  top_set_drop_kg IS NULL OR
  (load_mode IS NOT NULL AND load_mode = 'free_weight'
    AND top_set_drop_kg > 0 AND top_set_drop_kg <= 200)
);

COMMIT;
