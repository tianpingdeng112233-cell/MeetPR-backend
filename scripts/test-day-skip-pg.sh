#!/usr/bin/env bash
set -euo pipefail
if [[ -x /opt/homebrew/opt/postgresql@17/bin/postgres ]]; then export PATH=/opt/homebrew/opt/postgresql@17/bin:$PATH; fi
root="$(mktemp -d "${TMPDIR:?}/mpr109.XXXXXXXX")"
cleanup() {
  if [[ -e "$root/data/postmaster.pid" ]]; then pg_ctl -D "$root/data" -m fast -w stop >/dev/null; fi
  if [[ "$root" == "$TMPDIR"/mpr109.???????? ]]; then rm -rf -- "$root"; fi
}
trap cleanup EXIT
initdb -D "$root/data" -U probe --no-locale -E UTF8 --auth-local=trust --auth-host=reject >/dev/null
pg_ctl -D "$root/data" -o "-k $root -c listen_addresses='' -p 53109" -l "$root/pg.log" -w start >/dev/null || { cat "$root/pg.log"; exit 1; }
MPR109_TEST_SOCKET="$root" pnpm test tests/plans/day-skip-postgres.test.ts
