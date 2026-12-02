create table if not exists public.notes (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users (id) on delete cascade,
  title       text not null default '' check (char_length(title) <= 500),
  content     text not null default '' check (char_length(content) <= 50000),
  color       text not null default 'yellow'
              check (color in ('yellow', 'green', 'pink', 'purple', 'blue', 'gray')),
  pinned      boolean not null default false,   -- iPhone: shown at the top with a pin banner
  on_desktop  boolean not null default false,   -- Windows: shown as a desktop widget
  desktop_x   integer,
  desktop_y   integer,
  desktop_w   integer,
  desktop_h   integer,
  deleted_at  timestamptz,                      -- null = active; set = in Trash
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create index if not exists notes_user_updated_idx on public.notes (user_id, updated_at desc);

create or replace function public.notes_before_write()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    new.created_at := now();
    new.updated_at := now();
    return new;
  end if;

  new.user_id := old.user_id;
  new.created_at := old.created_at;
  if (new.title, new.content, new.color, new.pinned, new.deleted_at)
     is distinct from (old.title, old.content, old.color, old.pinned, old.deleted_at) then
    new.updated_at := now();
  else
    new.updated_at := old.updated_at;
  end if;
  return new;
end;
$$;

drop trigger if exists notes_before_update on public.notes;
drop trigger if exists notes_before_write on public.notes;
drop function if exists public.notes_before_update();
create trigger notes_before_write
  before insert or update on public.notes
  for each row execute function public.notes_before_write();

alter table public.notes enable row level security;

drop policy if exists "notes_select_own" on public.notes;
drop policy if exists "notes_insert_own" on public.notes;
drop policy if exists "notes_update_own" on public.notes;
drop policy if exists "notes_delete_own" on public.notes;

create policy "notes_select_own" on public.notes
  for select to authenticated using (user_id = (select auth.uid()));
create policy "notes_insert_own" on public.notes
  for insert to authenticated with check (user_id = (select auth.uid()));
create policy "notes_update_own" on public.notes
  for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "notes_delete_own" on public.notes
  for delete to authenticated using (user_id = (select auth.uid()));

-- Explicit grants, so this works even when "Grant API access to new tables automatically" is off.
revoke all on public.notes from anon;
grant select, insert, update, delete on public.notes to authenticated;  -- PC and iPhone apps (limited by RLS)
grant select, insert, update, delete on public.notes to service_role;   -- the notes-api function

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'notes'
  ) then
    alter publication supabase_realtime add table public.notes;
  end if;
end $$;
