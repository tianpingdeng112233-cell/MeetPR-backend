import { expect, it } from 'vitest';
import { cases, templates } from '../../specs/098-pre-training-warmup/contract-samples.json';
import { warmupsForDay } from '../../src/domain/warmups';

it.each(cases)('098 $name', ({ day, overrides, expected }) => {
  expect(warmupsForDay(templates, day, overrides).map((row) => row.id)).toEqual(expected);
});
