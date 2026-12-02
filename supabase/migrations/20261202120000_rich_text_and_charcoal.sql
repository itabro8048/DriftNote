-- DriftNote: formatted note bodies + the charcoal color (like Windows Sticky Notes).
-- Safe to run more than once.

-- 1. Formatted body. `content` stays the plain text (search, AI); `content_html` is the formatting.
alter table public.notes
  add column if not exists content_html text check (char_length(content_html) <= 200000);

-- 2. Seventh color: charcoal.
alter table public.notes drop constraint if exists notes_color_check;
alter table public.notes add constraint notes_color_check
  check (color in ('yellow', 'green', 'pink', 'purple', 'blue', 'gray', 'charcoal'));

-- 3. Trigger: also bump updated_at for formatting changes, and drop stale formatting when
--    something (e.g. ChatGPT) changes the plain text without sending new formatting.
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
  if new.content is distinct from old.content
     and new.content_html is not distinct from old.content_html then
    new.content_html := null;
  end if;
  if (new.title, new.content, new.content_html, new.color, new.pinned, new.deleted_at)
     is distinct from (old.title, old.content, old.content_html, old.color, old.pinned, old.deleted_at) then
    new.updated_at := now();
  else
    new.updated_at := old.updated_at;
  end if;
  return new;
end;
$$;
