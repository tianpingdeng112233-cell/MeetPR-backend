#!/usr/bin/env bash
# Synthetic data only. Never read a developer's PG* variables, .env or psqlrc.
set -eu
cd "$(dirname "$0")"
export LC_ALL=C
work=$(mktemp -d /tmp/meetpr085.XXXXXXXX)
run() { env -i PATH="$PATH" LC_ALL=C HOME="$work" "$@"; }
cleanup() {
  if [ -f "$work/pg/postmaster.pid" ]; then
    run pg_ctl -D "$work/pg" -m fast -w stop >/dev/null || return
  fi
  rm -rf -- "$work"
}
trap cleanup EXIT
run initdb -D "$work/pg" -U local085 -A trust -E UTF8 --no-locale >/dev/null
run pg_ctl -D "$work/pg" -l "$work/run.log" -o "-c listen_addresses='' -k $work" -w start >/dev/null
db() { run psql -X -qAt -h "$work" -U local085 -d postgres -v ON_ERROR_STOP=1 "$@"; }
db -c "SELECT version()"
cat ../../db/migrations/*.sql > "$work/schema.sql"
db -f "$work/schema.sql" >/dev/null
db -f fixture.sql >/dev/null
db -U report085 -v since=2025-12-01T00:00:00Z -v until=2025-12-15T00:00:00Z -v observed=2025-12-15T00:00:00Z \
   -v history=2025-11-01T00:00:00Z -f report.sql > "$work/aggregates"
node verify.mjs "$work/aggregates"
