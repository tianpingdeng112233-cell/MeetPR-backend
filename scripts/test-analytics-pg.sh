#!/usr/bin/env bash
set -euo pipefail
# This script never uses DATABASE_URL. Only its private socket is reachable.
root="$(mktemp -d /tmp/mpr085.XXXXXXXX)"
cleanup() {
  if [[ -e "$root/data/postmaster.pid" ]]; then pg_ctl -D "$root/data" -m fast -w stop >/dev/null; fi
  if [[ "$root" == /tmp/mpr085.???????? ]]; then rm -rf -- "$root"; fi
}
trap cleanup EXIT
initdb -D "$root/data" -U probe --no-locale -E UTF8 --auth-local=trust --auth-host=reject >/dev/null
pg_ctl -D "$root/data" -o "-k $root -c listen_addresses='' -p 53791" -l "$root/pg.log" -w start >/dev/null
MPR085_TEST_SOCKET="$root" pnpm test tests/events-v2-postgres.test.ts
