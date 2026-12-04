import type { IMemoryDb } from 'pg-mem';
import { runMigration } from './migrations';

export function migrateCoachSignup(mem: IMemoryDb) {
  // pg-mem executes SQL, but has no PL/pgSQL interpreter. Evaluate the migration's
  // actual guard query and its literal RAISE for this single supported block.
  mem.registerLanguage('plpgsql', ({ code }) => () => {
    const match =
      /^\s*BEGIN\s+IF EXISTS\s*\(([\s\S]+?)\)\s+THEN\s+RAISE EXCEPTION '([A-Z_]+)';\s*END IF;\s*END;?\s*$/i.exec(
        code,
      );
    if (!match?.[1]) throw new Error('Unsupported migration block');
    if (mem.public.many(match[1]).length) throw new Error(match[2]);
  });
  runMigration(mem, 'db/migrations/0096-coach-self-signup.sql');
}
