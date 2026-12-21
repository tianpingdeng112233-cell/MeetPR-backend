BEGIN;
SET search_path TO public;

-- Keep 0063's NULL guard and sparse pct rows. A weight selector may carry
-- an anchor only alongside a real percentage, never an unrelated intensity.
ALTER TABLE plan_sets DROP CONSTRAINT plan_sets_pct_anchor_check;
ALTER TABLE plan_sets ADD CONSTRAINT plan_sets_pct_anchor_check CHECK (
  pct_anchor IS NULL OR
  (pct_anchor IN ('one_rm', 'e1rm', 'top_set') AND load_mode IS NOT NULL AND
    (load_mode = 'pct' OR (load_mode IN ('bodyweight', 'weight_range') AND target_pct IS NOT NULL)))
);

COMMIT;

/* ROLLBACK
-- Revert writers first. The transaction fails safely if new anchored rows exist.
BEGIN;
SET search_path TO public;
ALTER TABLE plan_sets DROP CONSTRAINT plan_sets_pct_anchor_check;
ALTER TABLE plan_sets ADD CONSTRAINT plan_sets_pct_anchor_check CHECK (
  pct_anchor IS NULL OR
  (pct_anchor IN ('one_rm', 'e1rm', 'top_set') AND load_mode IS NOT NULL AND load_mode = 'pct')
);
COMMIT;
*/
