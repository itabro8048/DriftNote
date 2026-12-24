-- DriftNote Stage 7: reminders on tasks, sent as Web Push. Only adds things; safe to run more than once.
--
--   tasks.remind_at       when to remind (UTC timestamp; the apps show it in local time). null = no reminder.
--   tasks.remind_next_at  when the next alert is due (internal). null = nothing to send.
--   tasks.remind_count    alerts sent for the current remind_at (internal).
--   tasks.remind_sent_at  when the last alert went out (internal).
--
-- Rules:
--   * An alert repeats every 5 minutes, at most 12 times, until the task is done or in the Trash.
--     (Changed by 20261226000000_single_reminder.sql: now one alert only.)
--   * Changing remind_at (a new time, or a snooze) starts again from the new time.
--   * After downtime longer than the repeat window, one late alert is sent, then it stops.
--   * Sending only touches the internal columns, so it never changes updated_at.
--   * public.claim_due_reminders() marks due alerts as sent in one statement and returns them; overlapping
--     runs can't send the same alert twice (a row being claimed is locked, and the second run re-checks it).

alter table public.tasks add column if not exists remind_at      timestamptz;
alter table public.tasks add column if not exists remind_next_at timestamptz;
alter table public.tasks add column if not exists remind_count   smallint not null default 0;
alter table public.tasks add column if not exists remind_sent_at timestamptz;
create index if not exists tasks_remind_due_idx on public.tasks (remind_next_at) where remind_next_at is not null;

-- Same as before, plus: remind_at counts as an edit, and the internal reminder columns follow the rules above.
create or replace function public.tasks_before_write()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  is_app boolean := current_user in ('authenticated', 'anon');  -- the apps and the API's user, not the sender
  active boolean := new.remind_at is not null and new.done_at is null and new.deleted_at is null;
begin
  if tg_op = 'INSERT' then
    perform public.check_project_owner(new.project_id, new.user_id);
    new.created_at := now();
    new.updated_at := now();
    new.remind_count := 0;
    new.remind_sent_at := null;
    new.remind_next_at := case when active then new.remind_at end;
    return new;
  end if;
  new.user_id := old.user_id;
  new.created_at := old.created_at;
  if new.project_id is distinct from old.project_id then
    perform public.check_project_owner(new.project_id, new.user_id);
  end if;

  if new.remind_at is distinct from old.remind_at then
    -- a new time (or a snooze): start again
    new.remind_count := 0;
    new.remind_sent_at := null;
    new.remind_next_at := case when active then new.remind_at end;
  elsif (new.done_at, new.deleted_at) is distinct from (old.done_at, old.deleted_at) then
    -- done or Trash stops it; opened again or restored: only a reminder still ahead comes back
    new.remind_count := old.remind_count;
    new.remind_sent_at := old.remind_sent_at;
    new.remind_next_at := case when active and new.remind_at > now() then new.remind_at end;
  elsif is_app then
    -- the internal columns are the sender's alone
    new.remind_count := old.remind_count;
    new.remind_sent_at := old.remind_sent_at;
    new.remind_next_at := old.remind_next_at;
  end if;

  if (new.title, new.details, new.project_id, new.due_date, new.done_at, new.deleted_at, new.remind_at)
     is distinct from (old.title, old.details, old.project_id, old.due_date, old.done_at, old.deleted_at, old.remind_at) then
    new.updated_at := now();
  else
    new.updated_at := old.updated_at;
  end if;
  return new;
end;
$$;

-- Marks every due alert as sent and returns them (called by the push-send Edge Function).
create or replace function public.claim_due_reminders()
returns table (id uuid, user_id uuid, title text, remind_at timestamptz, remind_count smallint, late boolean)
language plpgsql
security definer
set search_path = ''
as $$
begin
  return query
  with due as (
    select t.id, (now() > t.remind_at + interval '1 hour') as late
    from public.tasks t
    where t.remind_next_at <= now() and t.done_at is null and t.deleted_at is null
    for update skip locked
  )
  update public.tasks t
     set remind_count   = least(t.remind_count + 1, 32767),
         remind_sent_at = now(),
         remind_next_at = case
           when due.late or t.remind_count + 1 >= 12 then null   -- the last one
           else now() + interval '5 minutes'
         end
    from due
   where t.id = due.id
     and t.remind_next_at <= now()                                -- re-checked after the lock
  returning t.id, t.user_id, t.title, t.remind_at, t.remind_count, due.late;
end;
$$;
revoke all on function public.claim_due_reminders() from public, anon, authenticated;
grant execute on function public.claim_due_reminders() to service_role;

-- The every-minute timer: also wakes the sender when a reminder is due.
create or replace function public.push_cron_tick()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  fn_url text;
  fn_secret text;
begin
  if not exists (select 1 from public.push_tests where sent_at is null and send_at <= now())
     and not exists (select 1 from public.tasks where remind_next_at <= now() and done_at is null and deleted_at is null) then
    return; -- nothing due: no call
  end if;
  select decrypted_secret into fn_url from vault.decrypted_secrets where name = 'driftnote_push_url';
  select decrypted_secret into fn_secret from vault.decrypted_secrets where name = 'driftnote_cron_secret';
  if fn_url is null or fn_secret is null then
    return; -- not set up yet
  end if;
  perform net.http_post(
    url := fn_url,
    headers := jsonb_build_object('content-type', 'application/json', 'x-cron-secret', fn_secret),
    body := '{}'::jsonb,
    timeout_milliseconds := 15000
  );
end;
$$;
revoke all on function public.push_cron_tick() from public, anon, authenticated;
