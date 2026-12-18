import type { Compilable } from 'kysely';
import type { Pool, QueryResultRow } from 'pg';

export const SNAPSHOT_DEADLINE_MS = 1000;
export const SNAPSHOT_RETRY_SECONDS = 5;
export class SnapshotUnavailable extends Error {}

// Kysely 0.28 has no per-query cancellation. Production snapshot reads own a
// checkout so abort can discard the socket, including a query waiting on a lock.
export async function readSnapshotRows<Row extends QueryResultRow>(
  query: Compilable<Row> & { execute(): Promise<Row[]> },
  pool: Pool | undefined,
  signal: AbortSignal,
): Promise<Row[]> {
  if (!pool) return query.execute();
  const client = await pool.connect();
  if (signal.aborted) {
    client.release();
    signal.throwIfAborted();
  }
  const discard = () => {
    client.release(true);
  };
  // pg emits a client error as well as rejecting the active query on disconnect.
  let connectionError: Error | undefined;
  const onError = (err: Error) => {
    connectionError = err;
  };
  client.on('error', onError);
  signal.addEventListener('abort', discard, { once: true });
  try {
    const compiled = query.compile();
    return (await client.query<Row>(compiled.sql, [...compiled.parameters])).rows;
  } finally {
    signal.removeEventListener('abort', discard);
    client.removeListener('error', onError);
    if (!signal.aborted) client.release(connectionError);
  }
}

async function loadWithDeadline<T>(load: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error('Snapshot read timed out');
      controller.abort(error);
      reject(error);
    }, SNAPSHOT_DEADLINE_MS);
  });
  try {
    return await Promise.race([load(controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Share a single read (including its result or cold-start failure) until the next refresh. */
export function snapshotCache<T>(
  load: (signal: AbortSignal) => Promise<T>,
  ttlMs: number,
  onFailure?: (cause: unknown, previous: T | undefined) => T,
) {
  let snapshot: T | undefined;
  let current: Promise<T> | undefined;
  let refreshAt = 0;
  return () => {
    const start = Date.now();
    if (!current || start >= refreshAt) {
      refreshAt = Infinity;
      current = loadWithDeadline(load).then(
        (value) => {
          snapshot = value;
          refreshAt = start + ttlMs;
          return value;
        },
        (cause: unknown) => {
          refreshAt = Date.now() + SNAPSHOT_RETRY_SECONDS * 1000;
          if (onFailure) return onFailure(cause, snapshot);
          if (snapshot !== undefined) return snapshot;
          throw new SnapshotUnavailable('No cached snapshot available', { cause });
        },
      );
    }
    return current;
  };
}
