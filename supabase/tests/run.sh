#!/usr/bin/env bash
# Applies the migration to a throwaway local PostgreSQL container (never a real Supabase project) and runs the tests.
set -euo pipefail
cd "$(dirname "$0")"
NAME="molecule-sql-test-$$"
trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true' EXIT
docker run -d --rm --name "$NAME" -e POSTGRES_PASSWORD=test -e POSTGRES_DB=molecule postgres:16-alpine >/dev/null
for _ in $(seq 1 40); do docker exec "$NAME" pg_isready -U postgres -d molecule >/dev/null 2>&1 && break; sleep 1; done
sleep 2
psql_() { docker exec -i "$NAME" psql -U postgres -d molecule -v ON_ERROR_STOP=1 -q "$@"; }
psql_ < 00_auth_stub.sql
psql_ -c "create table public.custom_molecules (owner_id char(64) primary key, note text)" -c "insert into public.custom_molecules values (repeat('a',64), 'legacy')"
psql_ < ../migrations/20261224000000_user_molecules.sql
psql_ < ../migrations/20261224000000_user_molecules.sql   # idempotent re-apply
psql_ < 10_tests.sql
psql_ -c "do \$\$ begin if (select note from public.custom_molecules) <> 'legacy' then raise exception 'legacy table changed'; end if; end \$\$" 
echo "legacy table untouched"
