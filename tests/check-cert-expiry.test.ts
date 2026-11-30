import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

describe('certificate expiry check', () => {
  it.each([
    ['Dec 21 00:00:00 2026 GMT', false],
    ['Dec 22 00:00:00 2026 GMT', true],
    ['Nov 30 00:00:00 2026 GMT', false],
  ] as const)('checks %s against the 21-day minimum', (notAfter, expected) => {
    const result = execFileSync(
      'python3',
      [
        '-B',
        '-c',
        [
          'import sys, ssl',
          'from scripts.check_cert_expiry import certificate_expiry',
          'now = ssl.cert_time_to_seconds("Dec 01 00:00:00 2026 GMT")',
          '_, ok = certificate_expiry(sys.argv[1], now)',
          'print(ok)',
        ].join('\n'),
        notAfter,
      ],
      { encoding: 'utf8' },
    );
    expect(result.trim()).toBe(expected ? 'True' : 'False');
  });
});

function runHostCheck(scenario: string) {
  return execFileSync(
    'python3',
    [
      '-B',
      '-c',
      [
        'import ssl',
        'from unittest.mock import Mock, patch',
        'from scripts.check_cert_expiry import check_host',
        'sleep = Mock()',
        scenario,
      ].join('\n'),
    ],
    { encoding: 'utf8' },
  ).trim();
}

it('passes on the third attempt after two connection failures', () => {
  const result =
    runHostCheck(`fetch = Mock(side_effect=[TimeoutError(), ConnectionResetError(), "Dec 22 00:00:00 2026 GMT"])
with patch("time.time", return_value=ssl.cert_time_to_seconds("Dec 01 00:00:00 2026 GMT")):
    assert check_host("example.test", None, fetch, sleep)
assert fetch.call_count == 3 and sleep.call_count == 2`);
  expect(result).toBe('example.test: notAfter=Dec 22 00:00:00 2026 GMT, remaining_days=21, PASS');
});

it('fails immediately when certificate verification fails', () => {
  const result = runHostCheck(`error = ssl.SSLCertVerificationError(1, "hostname mismatch")
fetch = Mock(side_effect=error)
assert not check_host("example.test", None, fetch, sleep)
fetch.assert_called_once()
sleep.assert_not_called()`);
  expect(result).toBe(
    'example.test: notAfter=unavailable, remaining_days=unavailable, FAIL: hostname mismatch',
  );
});
