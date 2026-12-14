// Read only approved, chronological Pino counters on stdin. No raw log output.
import { createInterface } from 'node:readline';

const channels = new Map();
const events = new Map();
const fields = ['received', 'accepted', 'skipped', 'inserted', 'duplicates'];
const names = new Set([
  'workout_log_start',
  'set_logged',
  'workout_log_save',
  'onboarding_step',
  'onboarding_complete',
  'bind_coach_action',
  'flow_cancel',
  'student_action',
  'coach_action',
  'install_clicked',
  'invite_landing_open',
  'visit',
  'trial',
]);
function version(s) {
  return typeof s === 'string' && /^(?:[0-9][a-zA-Z0-9._+-]{0,31}|cn-[0-9]{3,8})$/.test(s)
    ? s
    : null;
}
const count = (n) => Number.isSafeInteger(n) && n >= 0;
function bucket(table, key) {
  const k = JSON.stringify(key);
  if (!table.has(k))
    table.set(k, {
      ...key,
      received: 0,
      accepted: 0,
      skipped: 0,
      inserted: 0,
      duplicates: 0,
      imbalances: 0,
    });
  return table.get(k);
}
function add(total, row) {
  if (!fields.every((k) => count(row[k]))) {
    total.imbalances++;
    return;
  }
  if (row.received !== row.accepted + row.skipped || row.accepted !== row.inserted + row.duplicates)
    total.imbalances++;
  for (const k of fields) total[k] += row[k];
}
let last = -Infinity;
let invalid = 0;
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  let r;
  try {
    r = JSON.parse(line);
  } catch {
    invalid++;
    continue;
  }
  if (
    !['events_ingest', 'events_storage_error', 'events_ingest_skip', 'events_limited'].includes(
      r?.msg,
    )
  )
    continue;
  const time = typeof r.time === 'number' ? r.time : Date.parse(r.time);
  if (!Number.isFinite(time)) {
    invalid++;
    continue;
  }
  if (time < last) {
    process.stderr.write('Counters must be ordered by Pino time.\n');
    process.exit(2);
  }
  last = time;
  const key = {
    channel: ['feedback', 'site'].includes(r.channel) ? r.channel : 'events',
    platform: ['ios', 'android', 'web'].includes(r.platform) ? r.platform : null,
    version: version(r.app_version),
    build: version(r.build),
  };
  const c = bucket(channels, key);
  if (!('currentFailures' in c))
    Object.assign(c, {
      limited: 0,
      skipWarnings: 0,
      currentFailures: 0,
      peakFailures: 0,
      storageErrors: 0,
      failedRows: 0,
    });
  if (r.msg === 'events_ingest_skip') {
    c.skipWarnings++; // The batch counters already include skipped rows.
  } else if (r.msg === 'events_limited') {
    if (count(r.received)) c.limited += r.received;
    else invalid++;
  } else if (r.msg === 'events_storage_error') {
    c.storageErrors++;
    if (count(r.accepted)) c.failedRows += r.accepted;
    if (count(r.received) && r.received !== r.accepted + r.skipped) c.imbalances++;
    c.peakFailures = Math.max(c.peakFailures, ++c.currentFailures);
  } else {
    add(c, r);
    if (count(r.accepted) && r.accepted > 0) c.currentFailures = 0;
    if (Array.isArray(r.by_event)) {
      for (const row of r.by_event) {
        if (!row || typeof row !== 'object') {
          invalid++;
          continue;
        }
        const e = bucket(events, {
          ...key,
          name: names.has(row.name) ? row.name : 'other',
          schema: count(row.schema_version) ? row.schema_version : null,
        });
        add(e, row);
      }
      if (
        fields.some(
          (k) =>
            r[k] !== r.by_event.reduce((total, row) => total + (count(row?.[k]) ? row[k] : 0), 0),
        )
      )
        c.imbalances++;
    }
  }
}
console.log(
  JSON.stringify({ invalid, channels: [...channels.values()], events: [...events.values()] }),
);
