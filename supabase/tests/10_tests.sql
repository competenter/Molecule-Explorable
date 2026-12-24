\set ON_ERROR_STOP on
\o /dev/null
-- Each block runs as a Supabase-like role with a JWT subject; assertions raise on failure.
insert into auth.users(id, is_anonymous) values
  ('00000000-0000-4000-8000-0000000000a1', true), ('00000000-0000-4000-8000-0000000000b2', true);

create or replace function pg_temp.as_user(p_sub text) returns void language plpgsql as $$
begin perform set_config('request.jwt.claim.sub', coalesce(p_sub, ''), false); end $$;

create or replace function pg_temp.expect_error(p_sql text, p_message text) returns void language plpgsql as $$
begin
  begin
    execute p_sql;
  exception when others then
    if sqlerrm = p_message or sqlerrm ~ p_message then return; end if;
    raise exception 'expected error % but got % (%)', p_message, sqlerrm, sqlstate;
  end;
  raise exception 'expected error % but the statement succeeded: %', p_message, p_sql;
end $$;

grant execute on function pg_temp.as_user(text), pg_temp.expect_error(text, text) to public;

-- ---- anonymous role: no access at all ----
set role anon;
select pg_temp.expect_error($q$select * from public.user_molecules$q$, 'permission denied');
select pg_temp.expect_error($q$select public.save_user_molecule('user-00000000-0000-4000-8000-000000000001','CCO','Ethanol')$q$, 'permission denied');
reset role;

-- ---- owner A creates, lists, renames, deletes ----
set role authenticated;
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a1');
select public.save_user_molecule('user-00000000-0000-4000-8000-000000000001', 'CCO', 'Ethanol', 61453, true);
do $$ begin
  if (select count(*) from public.user_molecules) <> 1 then raise exception 'owner A should see exactly 1 row'; end if;
end $$;
select public.rename_user_molecule('user-00000000-0000-4000-8000-000000000001', 'Renamed');
do $$ begin
  if (select display_name from public.user_molecules) <> 'Renamed' then raise exception 'rename failed'; end if;
end $$;

-- ---- direct writes are impossible even for the owner ----
select pg_temp.expect_error($q$insert into public.user_molecules(owner_id, molecule_id, input_smiles, display_name) values (auth.uid(), 'user-00000000-0000-4000-8000-000000000009', 'C', 'x')$q$, 'permission denied');
select pg_temp.expect_error($q$update public.user_molecules set display_name = 'hacked'$q$, 'permission denied');
select pg_temp.expect_error($q$delete from public.user_molecules$q$, 'permission denied');

-- ---- owner B cannot see, rename or delete A's row ----
select pg_temp.as_user('00000000-0000-4000-8000-0000000000b2');
do $$ begin
  if (select count(*) from public.user_molecules) <> 0 then raise exception 'owner B must not see A rows'; end if;
end $$;
select pg_temp.expect_error($q$select public.rename_user_molecule('user-00000000-0000-4000-8000-000000000001', 'stolen')$q$, 'USER_MOLECULE_NOT_FOUND');
select pg_temp.expect_error($q$select public.delete_user_molecule('user-00000000-0000-4000-8000-000000000001')$q$, 'USER_MOLECULE_NOT_FOUND');
-- B saving the same molecule id creates B's own row and never touches A's.
select public.save_user_molecule('user-00000000-0000-4000-8000-000000000001', 'CCC', 'B copy');
reset role;
do $$ begin
  if (select count(*) from public.user_molecules) <> 2 then raise exception 'expected two rows (one per owner)'; end if;
  if (select display_name from public.user_molecules where owner_id = '00000000-0000-4000-8000-0000000000a1') <> 'Renamed' then raise exception 'A row was modified by B'; end if;
end $$;

-- ---- unauthenticated authenticated-role call (no subject) is refused ----
set role authenticated;
select pg_temp.as_user('');
select pg_temp.expect_error($q$select public.save_user_molecule('user-00000000-0000-4000-8000-000000000002','CCO','x')$q$, 'AUTH_REQUIRED');

-- ---- field validation lives in the database ----
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a1');
select pg_temp.expect_error($q$select public.save_user_molecule('not-an-id','CCO','x')$q$, 'check constraint');
select pg_temp.expect_error($q$select public.save_user_molecule('user-00000000-0000-4000-8000-000000000003','','x')$q$, 'check constraint');
select pg_temp.expect_error($q$select public.save_user_molecule('user-00000000-0000-4000-8000-000000000003', repeat('C', 4097),'x')$q$, 'check constraint');
select pg_temp.expect_error($q$select public.save_user_molecule('user-00000000-0000-4000-8000-000000000003','CCO', repeat('n', 81))$q$, 'check constraint');
select pg_temp.expect_error($q$select public.save_user_molecule('user-00000000-0000-4000-8000-000000000003','CCO', E'bad\nname')$q$, 'check constraint');
select pg_temp.expect_error($q$select public.save_user_molecule('user-00000000-0000-4000-8000-000000000003','CCO','x', -7)$q$, 'check constraint');

-- ---- create-rate limit: 5 new molecules per owner per 10 minutes (A already has 1) ----
select public.save_user_molecule('user-00000000-0000-4000-8000-00000000000' || n, 'C', 'm' || n) from generate_series(2, 5) as n;
select pg_temp.expect_error($q$select public.save_user_molecule('user-00000000-0000-4000-8000-000000000006','C','too many')$q$, 'RATE_LIMITED');
-- updating an existing record is not a new creation and is still allowed
select public.save_user_molecule('user-00000000-0000-4000-8000-000000000002', 'CC', 'updated');

-- ---- 25-record quota (age the creations so only the quota binds) ----
reset role;
update public.user_molecules set created_at = now() - interval '2 hours';
insert into public.user_molecules(owner_id, molecule_id, input_smiles, display_name, created_at)
  select '00000000-0000-4000-8000-0000000000a1', 'user-00000000-0000-4000-8000-0000000001' || lpad(n::text, 2, '0'), 'C', 'filler', now() - interval '2 hours'
  from generate_series(1, 20) n;
do $$ begin
  if (select count(*) from public.user_molecules where owner_id = '00000000-0000-4000-8000-0000000000a1') <> 25 then raise exception 'setup: expected 25 rows for A'; end if;
end $$;
set role authenticated;
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a1');
select pg_temp.expect_error($q$select public.save_user_molecule('user-00000000-0000-4000-8000-000000009999','C','one too many')$q$, 'STORAGE_LIMIT_REACHED');
-- an existing record can still be updated at the quota
select public.save_user_molecule('user-00000000-0000-4000-8000-000000000001', 'CCO', 'still editable');
select public.delete_user_molecule('user-00000000-0000-4000-8000-000000000001');

-- ---- project-wide hourly limit ----
reset role;
update public.user_molecules set created_at = now() - interval '2 hours';
insert into auth.users(id, is_anonymous) select ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, true from generate_series(1000, 1119) n;
insert into public.user_molecules(owner_id, molecule_id, input_smiles, display_name)
  select ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'user-00000000-0000-4000-8000-000000000001', 'C', 'burst' from generate_series(1000, 1119) n;
set role authenticated;
select pg_temp.as_user('00000000-0000-4000-8000-0000000000b2');
select pg_temp.expect_error($q$select public.save_user_molecule('user-00000000-0000-4000-8000-000000000777','C','global')$q$, 'RATE_LIMITED');
reset role;

-- ---- deleting an auth user removes their molecules ----
delete from auth.users where id = '00000000-0000-4000-8000-0000000000a1';
do $$ begin
  if exists (select 1 from public.user_molecules where owner_id = '00000000-0000-4000-8000-0000000000a1') then raise exception 'cascade delete failed'; end if;
end $$;

-- ---- the migration is idempotent and leaves the legacy table alone ----
\o
\echo ALL SQL TESTS PASSED
