-- DriftNote: a reminder goes off once (no more repeats every 5 minutes).
-- Replaces claim_due_reminders() so it never schedules a repeat, and stops any repeat already scheduled.
-- No table changes. Snooze (a new remind_at) still sets up a new single alert, as before.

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
         remind_next_at = null                                    -- one alert only
    from due
   where t.id = due.id
     and t.remind_next_at <= now()                                -- re-checked after the lock
  returning t.id, t.user_id, t.title, t.remind_at, t.remind_count, due.late;
end;
$$;
revoke all on function public.claim_due_reminders() from public, anon, authenticated;
grant execute on function public.claim_due_reminders() to service_role;

-- stop repeats that are already scheduled (alerts that went off at least once)
update public.tasks set remind_next_at = null where remind_count > 0 and remind_next_at is not null;
