import { expect, it } from 'vitest';
import samples from '../../specs/097-tempo-field/contract-samples.json';
import { formatTempo } from '../../src/routes/plans/tempo';

it.each(samples)('097 golden sample %# ($tempo_label)', ({ tempo, ...expected }) => {
  expect(formatTempo(tempo)).toStrictEqual(expected);
});

it('uses English for unnamed phases on English clients only', () => {
  expect(formatTempo([{ seconds: 2, phase: null }], 'en').legacy_hint).toBe('Tempo 2s');
  expect(formatTempo([{ seconds: 0, phase: '底部停住' }], 'en').legacy_hint).toBe('底部不停');
});

it('does not tell students to spend zero seconds on a single unnamed phase', () => {
  expect(formatTempo([{ seconds: 0, phase: null }]).legacy_hint).toBe('节奏 0');
  expect(formatTempo([{ seconds: 0, phase: null }], 'en').legacy_hint).toBe('Tempo 0');
});
