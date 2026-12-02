// In-memory NotesStore for tests and the local API server (mimics the database trigger).
import type { NotePatch, NoteRow, NotesStore } from './handler.ts';

export function memoryStore(): NotesStore & { rows: NoteRow[] } {
  const rows: NoteRow[] = [];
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
    async insert(f: NotePatch) {
      const t = stamp();
      const row: NoteRow = {
        id: crypto.randomUUID(), title: '', content: '', color: 'yellow', pinned: false, on_desktop: false,
        deleted_at: null, created_at: t, updated_at: t, ...f,
      } as NoteRow;
      rows.push(row);
      return { ...row };
    },
    async update(id, patch) {
      const r = rows.find((x) => x.id === id);
      if (!r) return null;
      const bumps = ['title', 'content', 'content_html', 'color', 'pinned', 'deleted_at'].some(
        (k) => k in patch && (patch as Record<string, unknown>)[k] !== r[k],
      );
      // mimic the database trigger: plain-text edits without new formatting drop the old formatting
      if ('content' in patch && patch.content !== r.content && !('content_html' in patch)) r.content_html = null;
      Object.assign(r, patch);
      if (bumps) r.updated_at = stamp();
      return { ...r };
    },
  };
}

