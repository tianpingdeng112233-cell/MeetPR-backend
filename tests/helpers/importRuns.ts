import { readFileSync } from 'node:fs';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../../src/db/types';

export async function createImportRuns(db: Kysely<Database>) {
  await sql.raw(readFileSync('db/migrations/0076-plan-import-runs.sql', 'utf8')).execute(db);
  await sql`ALTER TABLE plan_import_runs ALTER COLUMN trainee_id DROP NOT NULL,
 ADD COLUMN mode text NOT NULL DEFAULT 'single',
 ADD COLUMN week_call_limit integer NOT NULL DEFAULT 8`.execute(db);
}
