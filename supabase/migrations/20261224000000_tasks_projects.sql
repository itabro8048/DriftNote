-- DriftNote: tasks ("Reminders" tab) and projects. Only adds things; safe to run more than once.
--   projects: a name and a color. Archive (archived_at) or Trash (deleted_at) hides a project. Deleting one
--             for good (from the app's Trash) keeps its notes and tasks: they just lose the project.
--   tasks:    a title, optional details, an optional due date (a plain date, no time), done, Trash.
--   notes:    an optional project_id.

-- ---------------------------------------------------------------- projects
create table if not exists public.projects (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users (id) on delete cascade,
  name        text not null check (char_length(btrim(name)) between 1 and 100),
  color       text not null default 'blue'
              check (color in ('yellow', 'green', 'pink', 'purple', 'blue', 'gray', 'charcoal')),
  archived_at timestamptz,                      -- null = active; set = archived (hidden from the filter)
  deleted_at  timestamptz,                      -- null = active; set = in Trash
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
alter table public.projects add column if not exists deleted_at timestamptz;
create index if not exists projects_user_idx on public.projects (user_id);

-- ---------------------------------------------------------------- tasks
create table if not exists public.tasks (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users (id) on delete cascade,
  title       text not null check (char_length(btrim(title)) >= 1 and char_length(title) <= 500),
  details     text not null default '' check (char_length(details) <= 5000),
  project_id  uuid references public.projects (id) on delete set null,
  due_date    date,                             -- a plain date: never shifts with time zones or summer time
  done_at     timestamptz,                      -- null = open
  deleted_at  timestamptz,                      -- null = active; set = in Trash
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists tasks_user_idx on public.tasks (user_id, due_date);
create index if not exists tasks_project_idx on public.tasks (project_id) where project_id is not null;

-- ---------------------------------------------------------------- notes.project_id
alter table public.notes
  add column if not exists project_id uuid references public.projects (id) on delete set null;
create index if not exists notes_project_idx on public.notes (project_id) where project_id is not null;

-- ---------------------------------------------------------------- triggers
-- A task or note may only point at a project of the same user (RLS alone doesn't check foreign keys).
create or replace function public.check_project_owner(p_project uuid, p_user uuid)
returns void
language plpgsql
set search_path = ''
as $$
begin
  if p_project is not null and not exists (
    select 1 from public.projects where id = p_project and user_id = p_user
  ) then
    raise exception 'Unknown project' using errcode = '23503';
  end if;
end;
$$;

create or replace function public.projects_before_write()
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
  if (new.name, new.color, new.archived_at, new.deleted_at)
     is distinct from (old.name, old.color, old.archived_at, old.deleted_at) then
    new.updated_at := now();
  else
    new.updated_at := old.updated_at;
  end if;
  return new;
end;
$$;

create or replace function public.tasks_before_write()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    perform public.check_project_owner(new.project_id, new.user_id);
    new.created_at := now();
    new.updated_at := now();
    return new;
  end if;
  new.user_id := old.user_id;
  new.created_at := old.created_at;
  if new.project_id is distinct from old.project_id then
    perform public.check_project_owner(new.project_id, new.user_id);
  end if;
  if (new.title, new.details, new.project_id, new.due_date, new.done_at, new.deleted_at)
     is distinct from (old.title, old.details, old.project_id, old.due_date, old.done_at, old.deleted_at) then
    new.updated_at := now();
  else
    new.updated_at := old.updated_at;
  end if;
  return new;
end;
$$;

-- Same as before, plus project_id (owner check + it counts as an edit).
create or replace function public.notes_before_write()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    perform public.check_project_owner(new.project_id, new.user_id);
    new.created_at := now();
    new.updated_at := now();
    return new;
  end if;

  new.user_id := old.user_id;
  new.created_at := old.created_at;
  if new.project_id is distinct from old.project_id then
    perform public.check_project_owner(new.project_id, new.user_id);
  end if;
  if new.content is distinct from old.content
     and new.content_html is not distinct from old.content_html then
    new.content_html := null;
  end if;
  if (new.title, new.content, new.content_html, new.color, new.pinned, new.deleted_at, new.project_id)
     is distinct from (old.title, old.content, old.content_html, old.color, old.pinned, old.deleted_at, old.project_id) then
    new.updated_at := now();
  else
    new.updated_at := old.updated_at;
  end if;
  return new;
end;
$$;

drop trigger if exists projects_before_write on public.projects;
create trigger projects_before_write
  before insert or update on public.projects
  for each row execute function public.projects_before_write();

drop trigger if exists tasks_before_write on public.tasks;
create trigger tasks_before_write
  before insert or update on public.tasks
  for each row execute function public.tasks_before_write();

-- ---------------------------------------------------------------- row level security
alter table public.projects enable row level security;
alter table public.tasks enable row level security;

drop policy if exists "projects_select_own" on public.projects;
drop policy if exists "projects_insert_own" on public.projects;
drop policy if exists "projects_update_own" on public.projects;
drop policy if exists "projects_delete_own" on public.projects;
create policy "projects_select_own" on public.projects
  for select to authenticated using (user_id = (select auth.uid()));
create policy "projects_insert_own" on public.projects
  for insert to authenticated with check (user_id = (select auth.uid()));
create policy "projects_update_own" on public.projects
  for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
-- "Delete forever" from the Trash; notes and tasks keep their place (project_id becomes null)
create policy "projects_delete_own" on public.projects
  for delete to authenticated using (user_id = (select auth.uid()));

drop policy if exists "tasks_select_own" on public.tasks;
drop policy if exists "tasks_insert_own" on public.tasks;
drop policy if exists "tasks_update_own" on public.tasks;
drop policy if exists "tasks_delete_own" on public.tasks;
create policy "tasks_select_own" on public.tasks
  for select to authenticated using (user_id = (select auth.uid()));
create policy "tasks_insert_own" on public.tasks
  for insert to authenticated with check (user_id = (select auth.uid()));
create policy "tasks_update_own" on public.tasks
  for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "tasks_delete_own" on public.tasks
  for delete to authenticated using (user_id = (select auth.uid()));

revoke all on public.projects from anon;
revoke all on public.tasks from anon;
grant select, insert, update, delete on public.projects to authenticated;
grant select, insert, update, delete on public.tasks to authenticated;
grant select, insert, update, delete on public.projects to service_role;
grant select, insert, update, delete on public.tasks to service_role;
-- check_project_owner keeps its default EXECUTE grant: the triggers run as the signed-in user.
-- It reveals nothing: under RLS a user only sees their own projects.

-- ---------------------------------------------------------------- realtime
do $$
begin
  if not exists (select 1 from pg_publication_tables
                 where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'projects') then
    alter publication supabase_realtime add table public.projects;
  end if;
  if not exists (select 1 from pg_publication_tables
                 where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'tasks') then
    alter publication supabase_realtime add table public.tasks;
  end if;
end $$;
