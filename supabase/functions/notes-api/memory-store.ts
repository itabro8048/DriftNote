// In-memory stores for tests and the local API server (they mimic the database triggers).
import type { NotePatch, NoteRow, NotesStore, ProjectsStore, RowStore, TasksStore } from './handler.ts';

// deno-lint-ignore no-explicit-any
type AnyRow = Record<string, any> & { id: string; updated_at: string };

function memoryTable<Row extends AnyRow, Patch>(
  defaults: Record<string, unknown>,
  bumpKeys: string[],
  beforeUpdate?: (row: Row, patch: Patch) => void,
): RowStore<Row, Patch> & { rows: Row[] } {
  const rows: Row[] = [];
  let clock = 0;
  const stamp = () => new Date(Date.now() + clock++).toISOString();
  return {
    rows,
    async listAll() {
      return rows.map((r) => ({ ...r }));
    },
    async get(id) {
      const r = rows.find((x) => x.id === id);
      return r ? { ...r } : null;
    },
    async insert(f: Patch) {
      const t = stamp();
      const row = { id: crypto.randomUUID(), ...defaults, created_at: t, updated_at: t, ...f } as unknown as Row;
      rows.push(row);
      return { ...row };
    },
    async update(id, patch) {
      const r = rows.find((x) => x.id === id);
      if (!r) return null;
      const p = patch as Record<string, unknown>;
      const bumps = bumpKeys.some((k) => k in p && p[k] !== r[k]);
      beforeUpdate?.(r, patch);
      Object.assign(r, patch);
      if (bumps) (r as AnyRow).updated_at = stamp();
      return { ...r };
    },
  };
}

export function memoryStore(): NotesStore & { rows: NoteRow[] } {
  return memoryTable<NoteRow, NotePatch>(
    { title: '', content: '', color: 'yellow', pinned: false, on_desktop: false, project_id: null, deleted_at: null },
    ['title', 'content', 'content_html', 'color', 'pinned', 'deleted_at', 'project_id'],
    // plain-text edits without new formatting drop the old formatting
    (r, patch) => {
      if ('content' in patch && patch.content !== r.content && !('content_html' in patch)) r.content_html = null;
    },
  );
}

export function memoryTasksStore(): TasksStore & { rows: import('./handler.ts').TaskRow[] } {
  return memoryTable(
    { title: '', details: '', project_id: null, due_date: null, done_at: null, deleted_at: null, remind_at: null },
    ['title', 'details', 'project_id', 'due_date', 'done_at', 'deleted_at', 'remind_at'],
  );
}

export function memoryProjectsStore(): ProjectsStore & { rows: import('./handler.ts').ProjectRow[] } {
  return memoryTable({ name: '', color: 'blue', archived_at: null, deleted_at: null }, ['name', 'color', 'archived_at', 'deleted_at']);
}
