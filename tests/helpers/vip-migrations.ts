import { readFileSync } from 'node:fs';
// PostgreSQL names the inline column check; pg-mem assigns an opaque name.
export const entitlementsFixture = readFileSync(
  'db/migrations/0095-coach-entitlements.sql',
  'utf8',
).replace(
  'kind TEXT NOT NULL CHECK',
  'kind TEXT NOT NULL CONSTRAINT coach_entitlement_events_kind_check CHECK',
);
