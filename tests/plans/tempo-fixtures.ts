const item = { seconds: 3, phase: '下降' };
export const invalidTempos = [
  [],
  Array(6).fill(item),
  ...[-1, 61, 1.5, '3'].map((seconds) => [{ ...item, seconds }]),
  [{ ...item, phase: '字'.repeat(25) }],
  ...['下\0降', '\t下降', '下降\n', '下\u007f降', '\u0085', '\ud800', '下\udc00降'].map((phase) => [
    { ...item, phase },
  ]),
  [{ ...item, extra: true }],
  [{ phase: null }],
  [null],
  item,
];
