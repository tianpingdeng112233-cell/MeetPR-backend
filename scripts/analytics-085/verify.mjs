import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const raw = readFileSync(process.argv[2], 'utf8').trim();
const rows = raw.split('\n').map((line) => JSON.parse(line));
let passed = 0;
function expect(metric, expected) {
  assert.ok(
    rows.some(
      (row) => row.metric === metric && Object.entries(expected).every(([k, v]) => row[k] === v),
    ),
    JSON.stringify({ metric, expected, actual: rows.filter((row) => row.metric === metric) }),
  );
  passed++;
}
expect('coach_outcomes', {
  binds: 2,
  second_student: 1,
  first_publication: 1,
  first_real_set: 1,
  next_cycle: 1,
  real_sets: 8,
  extra_sets: 1,
  paid: 2,
  refunded: 1,
});
expect('delivery', {
  hours: 1,
  platform: 'ios',
  build: '50',
  confirmed: 9,
  mature: 8,
  immature: 1,
  automatic: 2,
  manual: 1,
  removed: 1,
  replaced: 1,
  unknown: 2,
  late: 1,
  rate: 0.25,
});
expect('delivery', { hours: 24, mature: 8, automatic: 3, manual: 1, unknown: 2, rate: 0.375 });
expect('delivery', { hours: 1, build: '51', confirmed: 3, unknown: 3, automatic: 0 });
expect('active_feedback', { kind: 'text', first_seen: 1, reopens: 2 });
expect('active_feedback', { kind: 'marker', first_seen: 2, reopens: 1 });
expect('pre_workout_review', {
  relation: 'same',
  eligible: 1,
  reviewed: 1,
  reviewed_items: 1,
  early: 1,
  first_today: 2,
  rate: 1,
});
expect('feedback_timing', {
  state: 'viewed_feedback',
  exercises: 1,
  delivered: 5,
  with_feedback: 1,
  video_rate: 0.2,
  first_delay_seconds: 3600,
  lead_seconds: 334800,
});
expect('picker', { coverage: 'all', opens: 1, exits_without_send: 0 });
for (const coverage of ['partial', 'none', 'load_failed', 'no_records']) {
  expect('picker', { coverage, opens: 1, exits_without_send: 1, rate: 1 });
}
expect('message_outcome', {
  kind: 'share',
  sent: 1,
  students: 1,
  next_message: true,
  matched: 'feedback',
  median_seconds: 1200,
});
expect('message_outcome', {
  kind: 'share',
  sent: 1,
  next_message: true,
  matched: 'unknown',
  median_seconds: 120,
});
expect('reuse', {
  feature: 'share',
  opportunity: 1,
  eligible: 1,
  used: 1,
  rate: 1,
  matched: 'feedback',
});
expect('reuse', { feature: 'share', opportunity: 2, eligible: 1, used: 0, rate: 0 });
expect('field_edit', { edits: 3, fields: 1, source: 'inherited', direction: 'up', reverted: 1 });
expect('completion', { method: 'partial_all', operations: 1, affected: 5 });
expect('timer_training', { starts: 1, adjusted_up: 1, different: 1, sessions: 2 });
expect('reuse', { feature: 'timer', opportunity: 1, used: 1 });
expect('front_camera', { switched_sets: 2, sessions: 1 });
expect('album', { saved: 1, attempts: 2, rate: 0.5 });
expect('plan_work', {
  source: 'excel',
  starts: 1,
  confirmed: 1,
  median_active_ms: 60000,
  blocked: 1,
});
expect('plan_work', { source: 'blank', confirmed: 0, abandoned: 1, abandon_rate: 1 });
expect('progress_adjustment', { action: 'progress', shown: 1, then_modified: 1 });
expect('coach_video', { clicks: 1, first_frames: 1, median_ms: 1000 });
expect('site', { build: 'cn-003', visits: 6, trials: 2 });
expect('storage', { platform: 'ios', name: 'workout_log_start', inserted: 0 });
expect('active_feedback', { kind: 'annotation', first_seen: 1, reopens: 1 });
expect('reuse', { feature: 'note', state: 'no_further_training', eligible: 0, rate: null });
expect('delivery', { platform: 'android', mature: 0, immature: 1, rate: null });
expect('feedback_timing', { state: 'no_opportunity', exercises: 1 });
expect('feedback_timing', { state: 'all', eligible: 1, coverage_rate: 1 });
assert.ok(!raw.includes('DO_NOT_EXPORT') && !raw.includes('00000000-0000-4000-'));
expect('system_sets', { source: 'silent', groups: 1 });
expect('system_sets', { source: 'hold', groups: 1 });
expect('field_edit', { field: 'reps', bulk: 1, edits: 0 });
expect('active_feedback', { kind: 'text', build: '27', first_seen: 1 });
expect('plan_work', { source: 'excel', unmatched_peak_total: 1, incomplete_peak_total: 2 });
expect('message_outcome', {
  kind: 'note',
  phase: 'after',
  exercise: '69cbc92d1f7a0cae9060bdf203564fc4',
  sent: 1,
});
expect('feedback_timing', { state: 'viewed_feedback', reviewed_before_next: 1, first_today: 1 });
expect('delivery', {
  platform: 'android',
  build: '28',
  hours: 1,
  automatic: 1,
  unknown: 1,
  rate: 0.5,
});
expect('video_timing', { platform: null, feedback: 1, median_seconds: 4080 });
expect('message_outcome', {
  kind: 'note',
  phase: 'during',
  exercise: '69cbc92d1f7a0cae9060bdf203564fc4',
  sent: 1,
});
console.log(passed, 'aggregate checks passed');

import { execFileSync } from 'node:child_process';

const common = { platform: 'ios', app_version: '1.0', build: '50' };
const totals = { received: 3, accepted: 2, skipped: 1, inserted: 1, duplicates: 1 };
const logs = [
  { msg: 'events_storage_error', ...common, received: 1, accepted: 1, skipped: 0 },
  { msg: 'events_ingest_skip', ...common, name: 'DO_NOT_EXPORT' },
  { msg: 'events_storage_error', ...common, received: 1, accepted: 1, skipped: 0 },
  {
    msg: 'events_ingest',
    ...common,
    ...totals,
    by_event: [{ ...totals, name: 'set_logged', schema_version: 2 }],
  },
  { msg: 'events_limited', channel: 'site', received: 10 },
  { msg: 'events_ingest', ...common, ...totals, duplicates: 0 },
];
const input = logs
  .map((row, i) => JSON.stringify({ ...row, time: new Date(i * 1000).toISOString() }))
  .join('\n');
const result = execFileSync(process.execPath, ['ingest.mjs'], { encoding: 'utf8', input });
assert.ok(!result.includes('DO_NOT_EXPORT'));
const health = JSON.parse(result);
assert.equal(health.channels.find((c) => c.channel === 'events').peakFailures, 2);
assert.equal(health.channels.find((c) => c.channel === 'events').currentFailures, 0);
assert.equal(health.channels.find((c) => c.channel === 'events').imbalances, 1);
assert.equal(health.channels.find((c) => c.channel === 'site').limited, 10);
assert.equal(health.events[0].inserted, 1);
console.log('Ingest diagnostics passed');
