-- Migration 0106: student account deletion (spec 011 §1).
-- Only replace constraints. Keep coach ownership and ordinary plan/attachment
-- deletion guards intact. No historical rows are updated or removed.
BEGIN;

-- The conversation owns both participants' messages and read cursors (0045).
ALTER TABLE conversations
  DROP CONSTRAINT conversations_student_id_fkey,
  ADD CONSTRAINT conversations_student_id_fkey
    FOREIGN KEY (student_id) REFERENCES users(id) ON DELETE CASCADE;

ALTER TABLE messages
  DROP CONSTRAINT messages_sender_id_fkey,
  ADD CONSTRAINT messages_sender_id_fkey
    FOREIGN KEY (sender_id) REFERENCES users(id) ON DELETE CASCADE;

ALTER TABLE conversation_reads
  DROP CONSTRAINT conversation_reads_user_id_fkey,
  ADD CONSTRAINT conversation_reads_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;

ALTER TABLE plans
  DROP CONSTRAINT plans_trainee_id_fkey,
  ADD CONSTRAINT plans_trainee_id_fkey
    FOREIGN KEY (trainee_id) REFERENCES users(id) ON DELETE CASCADE;

ALTER TABLE plan_groups
  DROP CONSTRAINT plan_groups_trainee_id_fkey,
  ADD CONSTRAINT plan_groups_trainee_id_fkey
    FOREIGN KEY (trainee_id) REFERENCES users(id) ON DELETE CASCADE;

ALTER TABLE plan_day_completions
  DROP CONSTRAINT plan_day_completions_student_id_fkey,
  ADD CONSTRAINT plan_day_completions_student_id_fkey
    FOREIGN KEY (student_id) REFERENCES users(id) ON DELETE CASCADE;

ALTER TABLE plan_day_shifts
  DROP CONSTRAINT plan_day_shifts_student_id_fkey,
  ADD CONSTRAINT plan_day_shifts_student_id_fkey
    FOREIGN KEY (student_id) REFERENCES users(id) ON DELETE CASCADE;

-- Batches belong to the plan. Losing an actor must not undo someone else's shift.
ALTER TABLE plan_shift_batches
  ALTER COLUMN actor_id DROP NOT NULL,
  DROP CONSTRAINT plan_shift_batches_actor_id_fkey,
  ADD CONSTRAINT plan_shift_batches_actor_id_fkey
    FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE SET NULL;

COMMIT;

-- Rollback by a new migration: restore RESTRICT for both trainee_id keys
-- and NO ACTION for the other six. Restore actor_id NOT NULL only if no
-- NULLs remain. Never invent an actor or discard a batch to satisfy it.
-- Reverting constraints cannot recover data from subsequent account deletions.
