import type { Request } from 'express';
import type { Kysely } from 'kysely';

import type { Database } from '../db/types';
import { reconcileStudentOneRm } from '../handlers/activity-ledger';
import { markOneRmPending } from '../handlers/training-one-rm';

/** Spec 107 switch, plus the push switch a PR that accompanies a raise needs. */
export interface OneRmAutoUpdate {
  autoUpdate: boolean;
  pushEnabled: boolean;
}

/**
 * Recompute an athlete's training 1RMs after a request's own write committed.
 * Never fails the request: the pending mark makes the session sweep repeat
 * whatever is missed here.
 */
export async function reconcileOneRmAfter(
  db: Kysely<Database>,
  oneRm: OneRmAutoUpdate | undefined,
  req: Request,
  studentId: string,
): Promise<void> {
  if (!oneRm?.autoUpdate) return;
  try {
    await markOneRmPending(db, studentId);
    await reconcileStudentOneRm(db, studentId, new Date(), {
      enabled: oneRm.pushEnabled,
      logger: req.log,
    });
  } catch (error: unknown) {
    req.log.warn({ err: error, studentId }, 'one_rm_reconcile_failed');
  }
}
