-- MOLECULE free-hosting data layer. NOT APPLIED to any database by this repository's tooling: review, then apply once with
-- the Supabase CLI or SQL editor. Additive only: the legacy table public.custom_molecules is not read, altered or dropped.
--
-- Trust model: the browser computes every scientific value with RDKit WebAssembly, so the database stores only the
-- user's *inputs* (SMILES, name, seed, minimise flag). Nothing scientific is client-authored here; each client
-- recomputes the record from these inputs. Everything below is enforced by PostgreSQL, not by browser code:
-- ownership (RLS), field formats and lengths (CHECK), quotas and create-rate limits (transactional, advisory-locked).

create table if not exists public.user_molecules (
    owner_id     uuid        not null references auth.users (id) on delete cascade,
    molecule_id  text        not null check (molecule_id ~ '^user-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
    input_smiles text        not null check (char_length(input_smiles) between 1 and 4096 and input_smiles !~ '[[:cntrl:]]'),
    display_name text        not null check (char_length(display_name) between 1 and 80 and display_name !~ '[[:cntrl:]]'),
    seed         integer     not null default 61453 check (seed >= -1),
    minimize     boolean     not null default true,
    created_at   timestamptz not null default now(),
    updated_at   timestamptz not null default now(),
    primary key (owner_id, molecule_id)
);

create index if not exists user_molecules_owner_created_idx on public.user_molecules (owner_id, created_at desc);
create index if not exists user_molecules_created_idx on public.user_molecules (created_at);

alter table public.user_molecules enable row level security;
alter table public.user_molecules force row level security;

-- Deny by default. Signed-in (including anonymous) users may read only their own rows; every write goes through the
-- SECURITY DEFINER functions below, so there are deliberately no insert/update/delete policies or table privileges.
revoke all on table public.user_molecules from public, anon, authenticated;
grant select on table public.user_molecules to authenticated;

drop policy if exists user_molecules_select_own on public.user_molecules;
create policy user_molecules_select_own on public.user_molecules
    for select to authenticated
    using (owner_id = (select auth.uid()));

-- Limits (mirroring the reference implementation where they can still bind):
--   25 records per owner; 5 creations per owner per 10 minutes; 120 creations per hour for the whole project;
--   a global ceiling on stored input bytes. The reference's 4 MiB per owner and 512 KiB per record cannot bind any more
--   (a record is at most 4096 + 80 characters), so they are replaced by the CHECK constraints above.
create or replace function public.save_user_molecule(
    p_molecule_id  text,
    p_input_smiles text,
    p_display_name text,
    p_seed         integer default 61453,
    p_minimize     boolean default true
) returns public.user_molecules
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_owner  uuid := (select auth.uid());
    v_row    public.user_molecules;
    v_exists boolean;
    v_count  integer;
    v_bytes  bigint;
begin
    if v_owner is null then
        raise exception 'AUTH_REQUIRED' using errcode = 'P0001', detail = 'A signed-in (anonymous or permanent) user is required.';
    end if;
    -- Serialise per owner and project-wide so the quota checks and the insert are one atomic decision.
    perform pg_advisory_xact_lock(hashtextextended('molecule-owner:' || v_owner::text, 648271904));
    perform pg_advisory_xact_lock(hashtextextended('molecule-global', 648271904));

    select exists (select 1 from public.user_molecules where owner_id = v_owner and molecule_id = p_molecule_id) into v_exists;
    if not v_exists then
        select count(*) into v_count from public.user_molecules where owner_id = v_owner;
        if v_count >= 25 then
            raise exception 'STORAGE_LIMIT_REACHED' using errcode = 'P0001', detail = 'At most 25 saved molecules per browser.';
        end if;
        select count(*) into v_count from public.user_molecules where owner_id = v_owner and created_at > now() - interval '10 minutes';
        if v_count >= 5 then
            raise exception 'RATE_LIMITED' using errcode = 'P0001', detail = 'At most 5 new molecules per 10 minutes.';
        end if;
        select count(*) into v_count from public.user_molecules where created_at > now() - interval '1 hour';
        if v_count >= 120 then
            raise exception 'RATE_LIMITED' using errcode = 'P0001', detail = 'The service is receiving too many new molecules; try again later.';
        end if;
        select coalesce(sum(octet_length(input_smiles) + octet_length(display_name) + 64), 0) into v_bytes from public.user_molecules;
        if v_bytes + octet_length(p_input_smiles) + octet_length(p_display_name) + 64 > 200 * 1024 * 1024 then
            raise exception 'STORAGE_LIMIT_REACHED' using errcode = 'P0001', detail = 'The shared storage ceiling has been reached.';
        end if;
    end if;

    insert into public.user_molecules as m (owner_id, molecule_id, input_smiles, display_name, seed, minimize)
    values (v_owner, p_molecule_id, p_input_smiles, p_display_name, coalesce(p_seed, 61453), coalesce(p_minimize, true))
    on conflict (owner_id, molecule_id) do update
        set input_smiles = excluded.input_smiles, display_name = excluded.display_name,
            seed = excluded.seed, minimize = excluded.minimize, updated_at = now()
    returning m.* into v_row;
    return v_row;
end;
$$;

create or replace function public.rename_user_molecule(p_molecule_id text, p_display_name text)
returns public.user_molecules
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_owner uuid := (select auth.uid());
    v_row   public.user_molecules;
begin
    if v_owner is null then
        raise exception 'AUTH_REQUIRED' using errcode = 'P0001';
    end if;
    update public.user_molecules as m
       set display_name = p_display_name, updated_at = now()
     where m.owner_id = v_owner and m.molecule_id = p_molecule_id
    returning m.* into v_row;
    if not found then
        raise exception 'USER_MOLECULE_NOT_FOUND' using errcode = 'P0001';
    end if;
    return v_row;
end;
$$;

create or replace function public.delete_user_molecule(p_molecule_id text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_owner uuid := (select auth.uid());
begin
    if v_owner is null then
        raise exception 'AUTH_REQUIRED' using errcode = 'P0001';
    end if;
    delete from public.user_molecules where owner_id = v_owner and molecule_id = p_molecule_id;
    if not found then
        raise exception 'USER_MOLECULE_NOT_FOUND' using errcode = 'P0001';
    end if;
    return true;
end;
$$;

revoke all on function public.save_user_molecule(text, text, text, integer, boolean) from public, anon, authenticated;
revoke all on function public.rename_user_molecule(text, text) from public, anon, authenticated;
revoke all on function public.delete_user_molecule(text) from public, anon, authenticated;
grant execute on function public.save_user_molecule(text, text, text, integer, boolean) to authenticated;
grant execute on function public.rename_user_molecule(text, text) to authenticated;
grant execute on function public.delete_user_molecule(text) to authenticated;
