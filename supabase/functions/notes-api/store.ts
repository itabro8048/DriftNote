// NotesStore backed by Supabase (service role key, so every query is scoped to OWNER_USER_ID by hand).

import type { NotePatch, NoteRow, NotesStore } from './handler.ts';

// deno-lint-ignore no-explicit-any
type SupabaseLike = any;

export function createSupabaseStore(client: SupabaseLike, ownerId: string): NotesStore {
  const table = () => client.from('notes');

  function check<T>(res: { data: T; error: { message: string } | null }): T {
    if (res.error) throw new Error(`Database error: ${res.error.message}`);
    return res.data;
  }

  return {
    async listAll(): Promise<NoteRow[]> {
      return check(await table().select('*').eq('user_id', ownerId)) ?? [];
    },
    async get(id: string): Promise<NoteRow | null> {
      return check(await table().select('*').eq('user_id', ownerId).eq('id', id).maybeSingle());
    },
    async insert(fields: NotePatch): Promise<NoteRow> {
      return check(await table().insert({ ...fields, user_id: ownerId }).select('*').single());
    },
    async update(id: string, patch: NotePatch): Promise<NoteRow | null> {
      return check(await table().update(patch).eq('user_id', ownerId).eq('id', id).select('*').maybeSingle());
    },
  };
}
