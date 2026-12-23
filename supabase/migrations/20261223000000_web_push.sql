-- Web Push (Stage 5): each device's push address, and queued "test in 1 minute" notifications.
-- Only adds things: no change to notes. Safe to run more than once.
--
-- Every minute pg_cron calls public.push_cron_tick(). It does nothing unless a notification is due;
-- then it calls the push-send Edge Function with a secret header. The function's address and the
-- secret live in Vault (names below), put there by scripts/setup-push.ps1, never in this file.

-- ---------- push subscriptions (one row per device that allowed notifications) ----------
create table if not exists public.push_subscriptions (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null default auth.uid() references auth.users (id) on delete cascade,
  endpoint     text not null unique check (endpoint like 'https://%' and char_length(endpoint) <= 2000),
  p256dh       text not null check (char_length(p256dh) <= 200),
  auth         text not null check (char_length(auth) <= 100),
  device       text not null default '' check (char_length(device) <= 300),
  created_at   timestamptz not null default now(),
  last_used_at timestamptz
);
create index if not exists push_subscriptions_user_idx on public.push_subscriptions (user_id);

alter table public.push_subscriptions enable row level security;
drop policy if exists "push_subscriptions_select_own" on public.push_subscriptions;
drop policy if exists "push_subscriptions_insert_own" on public.push_subscriptions;
drop policy if exists "push_subscriptions_update_own" on public.push_subscriptions;
drop policy if exists "push_subscriptions_delete_own" on public.push_subscriptions;
create policy "push_subscriptions_select_own" on public.push_subscriptions
  for select to authenticated using (user_id = (select auth.uid()));
create policy "push_subscriptions_insert_own" on public.push_subscriptions
  for insert to authenticated with check (user_id = (select auth.uid()));
create policy "push_subscriptions_update_own" on public.push_subscriptions
  for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "push_subscriptions_delete_own" on public.push_subscriptions
  for delete to authenticated using (user_id = (select auth.uid()));

revoke all on public.push_subscriptions from anon;
grant select, insert, update, delete on public.push_subscriptions to authenticated;
grant select, insert, update, delete on public.push_subscriptions to service_role;

-- ---------- test notifications ("Send a test in 1 minute") ----------
create table if not exists public.push_tests (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references auth.users (id) on delete cascade,
  send_at    timestamptz not null default now() + interval '1 minute',
  sent_at    timestamptz,                                   -- set when push-send picks it up
  created_at timestamptz not null default now(),
  check (send_at <= created_at + interval '1 hour')
);
create index if not exists push_tests_due_idx on public.push_tests (send_at) where sent_at is null;

alter table public.push_tests enable row level security;
drop policy if exists "push_tests_select_own" on public.push_tests;
drop policy if exists "push_tests_insert_own" on public.push_tests;
create policy "push_tests_select_own" on public.push_tests
  for select to authenticated using (user_id = (select auth.uid()));
create policy "push_tests_insert_own" on public.push_tests
  for insert to authenticated with check (user_id = (select auth.uid()) and sent_at is null);

revoke all on public.push_tests from anon;
grant select, insert on public.push_tests to authenticated;
grant select, insert, update, delete on public.push_tests to service_role;

-- ---------- the every-minute timer ----------
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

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
  if not exists (select 1 from public.push_tests where sent_at is null and send_at <= now()) then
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

select cron.schedule('driftnote-push', '* * * * *', 'select public.push_cron_tick()');
