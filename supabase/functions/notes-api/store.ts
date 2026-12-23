// Stores backed by Supabase (service role key, so every query is scoped to OWNER_USER_ID by hand).

import type { NotesStore, ProjectsStore, RowStore, TasksStore } from './handler.ts';

// deno-lint-ignore no-explicit-any
type SupabaseLike = any;

function check<T>(res: { data: T; error: { message: string } | null }): T {
  if (res.error) throw new Error(`Database error: ${res.error.message}`);
  return res.data;
}

function tableStore<Row, Patch>(client: SupabaseLike, ownerId: string, name: string): RowStore<Row, Patch> {
  const table = () => client.from(name);
  return {
    async listAll(): Promise<Row[]> {
      return check(await table().select('*').eq('user_id', ownerId)) ?? [];
    },
    async get(id: string): Promise<Row | null> {
      return check(await table().select('*').eq('user_id', ownerId).eq('id', id).maybeSingle());
    },
    async insert(fields: Patch): Promise<Row> {
      return check(await table().insert({ ...fields, user_id: ownerId }).select('*').single());
    },
    async update(id: string, patch: Patch): Promise<Row | null> {
      return check(await table().update(patch).eq('user_id', ownerId).eq('id', id).select('*').maybeSingle());
    },
  };
}

export function createSupabaseStore(client: SupabaseLike, ownerId: string): NotesStore {
  return tableStore(client, ownerId, 'notes');
}
export function createTasksStore(client: SupabaseLike, ownerId: string): TasksStore {
  return tableStore(client, ownerId, 'tasks');
}
export function createProjectsStore(client: SupabaseLike, ownerId: string): ProjectsStore {
  return tableStore(client, ownerId, 'projects');
}
