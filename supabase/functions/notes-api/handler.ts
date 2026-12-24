// DriftNote API: REST (ChatGPT Custom GPT Actions) + MCP (Gemini, Claude) over one handler.
// Notes, tasks (the "Reminders" tab) and projects.
// Pure logic with an injected store, so it runs in Deno (Supabase Edge) and in Node tests.

import { buildOpenApi } from './openapi.ts';

export const COLORS = ['yellow', 'green', 'pink', 'purple', 'blue', 'gray', 'charcoal'] as const;
export const TITLE_MAX = 500;
export const CONTENT_MAX = 50000;
export const TASK_DETAILS_MAX = 5000;
export const PROJECT_NAME_MAX = 100;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 5000;
const MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const SERVER_INFO = { name: 'driftnote', title: 'DriftNote', version: '1.0.0' };

export interface NoteRow {
  id: string;
  user_id?: string;
  title: string;
  content: string;
  content_html?: string | null;
  color: string;
  pinned: boolean;
  on_desktop: boolean;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
  [key: string]: unknown;
}

export interface NotePatch {
  title?: string;
  content?: string;
  /** Set only by the apps (never through this API); the database clears it when `content` changes alone. */
  content_html?: string | null;
  color?: string;
  pinned?: boolean;
  on_desktop?: boolean;
  deleted_at?: string | null;
  project_id?: string | null;
}

export interface TaskRow {
  id: string;
  user_id?: string;
  title: string;
  details: string;
  project_id: string | null;
  /** A plain date, YYYY-MM-DD (no time, no time zone). */
  due_date: string | null;
  done_at: string | null;
  deleted_at: string | null;
  /** When to send a reminder (UTC). */
  remind_at?: string | null;
  created_at: string;
  updated_at: string;
  [key: string]: unknown;
}

export interface TaskPatch {
  title?: string;
  details?: string;
  project_id?: string | null;
  due_date?: string | null;
  done_at?: string | null;
  deleted_at?: string | null;
  remind_at?: string | null;
}

export interface ProjectRow {
  id: string;
  user_id?: string;
  name: string;
  color: string;
  archived_at: string | null;
  deleted_at?: string | null;
  created_at: string;
  updated_at: string;
  [key: string]: unknown;
}

export interface ProjectPatch {
  name?: string;
  color?: string;
  archived_at?: string | null;
  deleted_at?: string | null;
}

/** Storage for one table. Every method is scoped to the owner by the implementation. */
export interface RowStore<Row, Patch> {
  listAll(): Promise<Row[]>;
  get(id: string): Promise<Row | null>;
  insert(fields: Patch): Promise<Row>;
  update(id: string, patch: Patch): Promise<Row | null>;
}
export type NotesStore = RowStore<NoteRow, NotePatch>;
export type TasksStore = RowStore<TaskRow, TaskPatch>;
export type ProjectsStore = RowStore<ProjectRow, ProjectPatch>;

export interface HandlerOptions {
  store: NotesStore;
  tasks: TasksStore;
  projects: ProjectsStore;
  apiKey: string;
  /** Public base URL of the function, e.g. https://<ref>.supabase.co/functions/v1/notes-api */
  publicBaseUrl: string;
  now?: () => Date;
}

class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers':
    'authorization, content-type, accept, mcp-protocol-version, mcp-session-id, x-client-info, apikey',
  'Access-Control-Max-Age': '86400',
};

function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8', ...extra },
  });
}

function empty(status: number, extra: Record<string, string> = {}): Response {
  return new Response(null, { status, headers: { ...CORS_HEADERS, ...extra } });
}

function errorResponse(status: number, message: string): Response {
  return json({ error: message }, status);
}

// ---------- auth ----------

async function sha256(text: string): Promise<Uint8Array> {
  const data = new TextEncoder().encode(text);
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data));
}

/** Constant-time comparison (hashing first makes the length irrelevant). */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([sha256(a), sha256(b)]);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) diff |= ha[i] ^ hb[i];
  return diff === 0;
}

function bearerToken(req: Request): string | null {
  const h = req.headers.get('authorization') || '';
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

// ---------- validation ----------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireUuid(id: unknown, what = 'note'): string {
  if (typeof id !== 'string' || !UUID_RE.test(id)) throw new ApiError(400, `id must be a ${what} UUID`);
  return id.toLowerCase();
}

/** project_id in a body: a project UUID, or null for "no project". */
function parseProjectId(value: unknown): string | null {
  if (value === null || value === '') return null;
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw new ApiError(400, 'project_id must be a project UUID or null');
  }
  return value.toLowerCase();
}

/** project_id as a list filter: a project UUID, or "none" for items without a project. */
function parseProjectFilter(value: unknown): string {
  if (value === 'none') return 'none';
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw new ApiError(400, 'project_id must be a project UUID or "none"');
  }
  return value.toLowerCase();
}

function parseText(value: unknown, name: string, max: number): string {
  if (typeof value !== 'string') throw new ApiError(400, `${name} must be a string`);
  if ([...value].length > max) throw new ApiError(400, `${name} is longer than ${max} characters`);
  return value;
}

function parseColor(value: unknown): string {
  if (typeof value !== 'string' || !(COLORS as readonly string[]).includes(value)) {
    throw new ApiError(400, `color must be one of: ${COLORS.join(', ')}`);
  }
  return value;
}

/** A plain calendar date, YYYY-MM-DD. */
export function isPlainDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

function parseDate(value: unknown, name: string): string {
  if (!isPlainDate(value)) throw new ApiError(400, `${name} must be a date like 2026-12-31`);
  return value;
}

const DATE_TIME = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,6})?)?(Z|[+-](0\d|1[0-4]):[0-5]\d)$/;

/** A moment in time with its offset ("2026-12-24T09:00:00+02:00" or "...Z"), returned in UTC. */
export function parseDateTime(value: unknown, name: string): string {
  const m = typeof value === 'string' ? DATE_TIME.exec(value) : null;
  const ms = m && isPlainDate(m[1]) ? Date.parse(value as string) : NaN;
  if (!Number.isFinite(ms)) {
    throw new ApiError(400, `${name} must be a date and time with the user's UTC offset, like 2026-12-24T09:00:00+02:00`);
  }
  return new Date(ms).toISOString();
}

function parseLimit(value: unknown): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > MAX_LIMIT) {
    throw new ApiError(400, `limit must be a whole number from 1 to ${MAX_LIMIT}`);
  }
  return n;
}

function given(src: Record<string, unknown>, key: string): boolean {
  return src[key] !== undefined && src[key] !== '';
}

function objectBody(input: unknown): Record<string, unknown> {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new ApiError(400, 'Body must be a JSON object');
  }
  return input as Record<string, unknown>;
}

function rejectUnknown(src: Record<string, unknown>, allowed: string[]) {
  const unknownKeys = Object.keys(src).filter((k) => !allowed.includes(k) && k !== 'id');
  if (unknownKeys.length) throw new ApiError(400, `Unknown field(s): ${unknownKeys.join(', ')}`);
}

function parseBool(value: unknown, name: string): boolean {
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new ApiError(400, `${name} must be true or false`);
}

/** Validates writable fields. `requireSome` = at least one field must be present. */
export function validateFields(input: unknown, mode: 'create' | 'update'): NotePatch {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new ApiError(400, 'Body must be a JSON object');
  }
  const src = input as Record<string, unknown>;
  const allowed = ['title', 'content', 'color', 'pinned', 'on_desktop', 'project_id'];
  const unknownKeys = Object.keys(src).filter((k) => !allowed.includes(k) && k !== 'id');
  if (unknownKeys.length) throw new ApiError(400, `Unknown field(s): ${unknownKeys.join(', ')}`);

  const out: NotePatch = {};
  if (src.title !== undefined) {
    if (typeof src.title !== 'string') throw new ApiError(400, 'title must be a string');
    if ([...src.title].length > TITLE_MAX) throw new ApiError(400, `title is longer than ${TITLE_MAX} characters`);
    out.title = src.title;
  }
  if (src.content !== undefined) {
    if (typeof src.content !== 'string') throw new ApiError(400, 'content must be a string');
    if ([...src.content].length > CONTENT_MAX) {
      throw new ApiError(400, `content is longer than ${CONTENT_MAX} characters`);
    }
    out.content = src.content;
  }
  if (src.color !== undefined) {
    if (typeof src.color !== 'string' || !(COLORS as readonly string[]).includes(src.color)) {
      throw new ApiError(400, `color must be one of: ${COLORS.join(', ')}`);
    }
    out.color = src.color;
  }
  if (src.pinned !== undefined) out.pinned = parseBool(src.pinned, 'pinned');
  if (src.on_desktop !== undefined) out.on_desktop = parseBool(src.on_desktop, 'on_desktop');
  if (src.project_id !== undefined) out.project_id = parseProjectId(src.project_id);

  if (mode === 'create') {
    if (!(out.title || '').trim() && !(out.content || '').trim()) {
      throw new ApiError(400, 'A new note needs a title or content');
    }
  } else if (Object.keys(out).length === 0) {
    throw new ApiError(400, 'Nothing to update: send title, content, color, pinned, on_desktop or project_id');
  }
  return out;
}

/** Color for a new note: one no active note uses, else the least used (same rule as shared/colors.js). */
export function pickColor(notes: NoteRow[]): string {
  const count = (c: string) => notes.filter((n) => !n.deleted_at && n.color === c).length;
  return COLORS.reduce<string>((best, c) => (count(c) < count(best) ? c : best), COLORS[0]);
}

// ---------- search / listing ----------

/**
 * Lowercase, Unicode-normalize, drop Hebrew niqqud/cantillation, and treat Hebrew ־ ״ ׳ (and curly
 * quotes, dashes) as the plain - " ' so searches match either way. Same rule as searchKey in
 * shared/richtext.js.
 */
export function normalizeText(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/[\u0591-\u05BD\u05BF\u05C1\u05C2\u05C4\u05C5\u05C7]/g, '') // Hebrew points and cantillation marks
    .replace(/[\u0300-\u036F]/g, '') // Latin combining accents
    .replace(/[\u05BE\u2010-\u2015\u2212]/g, '-')
    .replace(/[\u05F4\u201C\u201D\u201E]/g, '"')
    .replace(/[\u05F3\u2018\u2019\u201A]/g, "'")
    .toLocaleLowerCase();
}

export interface ListFilters {
  q?: string;
  color?: string;
  pinned?: boolean;
  on_desktop?: boolean;
  trash?: boolean;
  include_deleted?: boolean;
  limit?: number;
  /** A project UUID, or "none". */
  project_id?: string;
}

export function filterAndSort(rows: NoteRow[], f: ListFilters): NoteRow[] {
  const words = f.q ? normalizeText(f.q).split(/\s+/).filter(Boolean) : [];
  const result = rows.filter((n) => {
    if (f.include_deleted) {
      // everything
    } else if (f.trash) {
      if (!n.deleted_at) return false;
    } else if (n.deleted_at) {
      return false;
    }
    if (f.color && n.color !== f.color) return false;
    if (f.pinned !== undefined && n.pinned !== f.pinned) return false;
    if (f.on_desktop !== undefined && n.on_desktop !== f.on_desktop) return false;
    if (f.project_id && (n.project_id ?? 'none') !== f.project_id) return false;
    if (words.length) {
      const hay = normalizeText(`${n.title}\n${n.content}`);
      if (!words.every((w) => hay.includes(w))) return false;
    }
    return true;
  });
  result.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0;
  });
  return result.slice(0, f.limit ?? DEFAULT_LIMIT);
}

function parseFilters(src: Record<string, unknown>): ListFilters {
  const f: ListFilters = {};
  if (src.q !== undefined && src.q !== '') {
    if (typeof src.q !== 'string') throw new ApiError(400, 'q must be a string');
    f.q = src.q;
  }
  if (src.color !== undefined && src.color !== '') {
    if (typeof src.color !== 'string' || !(COLORS as readonly string[]).includes(src.color)) {
      throw new ApiError(400, `color must be one of: ${COLORS.join(', ')}`);
    }
    f.color = src.color;
  }
  if (src.pinned !== undefined && src.pinned !== '') f.pinned = parseBool(src.pinned, 'pinned');
  if (src.on_desktop !== undefined && src.on_desktop !== '') f.on_desktop = parseBool(src.on_desktop, 'on_desktop');
  if (src.trash !== undefined && src.trash !== '') f.trash = parseBool(src.trash, 'trash');
  if (src.include_deleted !== undefined && src.include_deleted !== '') {
    f.include_deleted = parseBool(src.include_deleted, 'include_deleted');
  }
  if (given(src, 'limit')) f.limit = parseLimit(src.limit);
  if (given(src, 'project_id')) f.project_id = parseProjectFilter(src.project_id);
  return f;
}

/** The public shape of a note (no user_id, no widget geometry). */
export function publicNote(n: NoteRow) {
  return {
    id: n.id,
    title: n.title,
    content: n.content,
    has_formatting: !!n.content_html,
    color: n.color,
    pinned: n.pinned,
    on_desktop: n.on_desktop,
    project_id: (n.project_id as string | null | undefined) ?? null,
    in_trash: !!n.deleted_at,
    deleted_at: n.deleted_at,
    created_at: n.created_at,
    updated_at: n.updated_at,
  };
}

// ---------- tasks ----------

/** Validates task fields. `done` becomes done_at (now, or null). */
export function validateTask(input: unknown, mode: 'create' | 'update', now: Date): TaskPatch {
  const src = objectBody(input);
  rejectUnknown(src, ['title', 'details', 'project_id', 'due_date', 'done', 'remind_at']);
  const out: TaskPatch = {};
  if (src.title !== undefined) {
    out.title = parseText(src.title, 'title', TITLE_MAX);
    if (!out.title.trim()) throw new ApiError(400, 'title must not be empty');
  }
  if (src.details !== undefined) out.details = parseText(src.details, 'details', TASK_DETAILS_MAX);
  if (src.project_id !== undefined) out.project_id = parseProjectId(src.project_id);
  if (src.due_date !== undefined) out.due_date = src.due_date === null || src.due_date === '' ? null : parseDate(src.due_date, 'due_date');
  if (src.done !== undefined) out.done_at = parseBool(src.done, 'done') ? now.toISOString() : null;
  if (src.remind_at !== undefined) {
    out.remind_at = src.remind_at === null || src.remind_at === '' ? null : parseDateTime(src.remind_at, 'remind_at');
  }
  if (mode === 'create') {
    if (out.title === undefined) throw new ApiError(400, 'A new task needs a title');
  } else if (Object.keys(out).length === 0) {
    throw new ApiError(400, 'Nothing to update: send title, details, project_id, due_date, done or remind_at');
  }
  return out;
}

export interface TaskFilters {
  q?: string;
  project_id?: string;
  status?: 'open' | 'done' | 'all';
  due_from?: string;
  due_to?: string;
  trash?: boolean;
  include_deleted?: boolean;
  limit?: number;
}

function parseTaskFilters(src: Record<string, unknown>): TaskFilters {
  const f: TaskFilters = {};
  if (given(src, 'q')) f.q = parseText(src.q, 'q', 1000);
  if (given(src, 'project_id')) f.project_id = parseProjectFilter(src.project_id);
  if (given(src, 'status')) {
    if (!['open', 'done', 'all'].includes(src.status as string)) throw new ApiError(400, 'status must be open, done or all');
    f.status = src.status as TaskFilters['status'];
  }
  if (given(src, 'due_from')) f.due_from = parseDate(src.due_from, 'due_from');
  if (given(src, 'due_to')) f.due_to = parseDate(src.due_to, 'due_to');
  if (given(src, 'trash')) f.trash = parseBool(src.trash, 'trash');
  if (given(src, 'include_deleted')) f.include_deleted = parseBool(src.include_deleted, 'include_deleted');
  if (given(src, 'limit')) f.limit = parseLimit(src.limit);
  return f;
}

/** Open tasks first (by due date, no date last, then oldest first), then done tasks (latest first). */
export function filterAndSortTasks(rows: TaskRow[], f: TaskFilters): TaskRow[] {
  const words = f.q ? normalizeText(f.q).split(/\s+/).filter(Boolean) : [];
  const status = f.include_deleted ? 'all' : (f.status ?? 'open');
  const result = rows.filter((t) => {
    if (f.include_deleted) {
      // everything
    } else if (f.trash) {
      if (!t.deleted_at) return false;
    } else if (t.deleted_at) {
      return false;
    }
    if (status === 'open' && t.done_at) return false;
    if (status === 'done' && !t.done_at) return false;
    if (f.project_id && (t.project_id ?? 'none') !== f.project_id) return false;
    if ((f.due_from || f.due_to) && !t.due_date) return false;
    if (f.due_from && t.due_date! < f.due_from) return false;
    if (f.due_to && t.due_date! > f.due_to) return false;
    if (words.length) {
      const hay = normalizeText(`${t.title}\n${t.details}`);
      if (!words.every((w) => hay.includes(w))) return false;
    }
    return true;
  });
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  result.sort((a, b) => {
    if (!!a.done_at !== !!b.done_at) return a.done_at ? 1 : -1;
    if (a.done_at && b.done_at) return cmp(b.done_at, a.done_at);
    if (a.due_date !== b.due_date) {
      if (!a.due_date) return 1;
      if (!b.due_date) return -1;
      return cmp(a.due_date, b.due_date);
    }
    return cmp(a.created_at, b.created_at);
  });
  return result.slice(0, f.limit ?? DEFAULT_LIMIT);
}

export function publicTask(t: TaskRow) {
  return {
    id: t.id,
    title: t.title,
    details: t.details,
    project_id: t.project_id ?? null,
    due_date: t.due_date ?? null,
    done: !!t.done_at,
    done_at: t.done_at ?? null,
    remind_at: t.remind_at ?? null,
    in_trash: !!t.deleted_at,
    deleted_at: t.deleted_at,
    created_at: t.created_at,
    updated_at: t.updated_at,
  };
}

// ---------- projects ----------

export function validateProject(input: unknown, mode: 'create' | 'update', now: Date): ProjectPatch {
  const src = objectBody(input);
  rejectUnknown(src, ['name', 'color', 'archived']);
  const out: ProjectPatch = {};
  if (src.name !== undefined) {
    out.name = parseText(src.name, 'name', PROJECT_NAME_MAX).trim();
    if (!out.name) throw new ApiError(400, 'name must not be empty');
  }
  if (src.color !== undefined) out.color = parseColor(src.color);
  if (src.archived !== undefined) out.archived_at = parseBool(src.archived, 'archived') ? now.toISOString() : null;
  if (mode === 'create') {
    if (out.name === undefined) throw new ApiError(400, 'A new project needs a name');
  } else if (Object.keys(out).length === 0) {
    throw new ApiError(400, 'Nothing to update: send name, color or archived');
  }
  return out;
}

/** Active projects first, then by name. Archived and Trash ones only when asked for. */
export function sortProjects(rows: ProjectRow[], includeArchived: boolean, limit = DEFAULT_LIMIT, includeDeleted = false): ProjectRow[] {
  return rows
    .filter((p) => (includeArchived || !p.archived_at) && (includeDeleted || !p.deleted_at))
    .sort((a, b) => (!!a.archived_at !== !!b.archived_at ? (a.archived_at ? 1 : -1) : a.name.localeCompare(b.name)))
    .slice(0, limit);
}

export function publicProject(p: ProjectRow) {
  return {
    id: p.id,
    name: p.name,
    color: p.color,
    archived: !!p.archived_at,
    archived_at: p.archived_at,
    in_trash: !!p.deleted_at,
    deleted_at: p.deleted_at ?? null,
    created_at: p.created_at,
    updated_at: p.updated_at,
  };
}

/** The same rule as pickColor, for projects (archived and Trash ones don't count). */
function pickProjectColor(rows: ProjectRow[]): string {
  const count = (c: string) => rows.filter((p) => !p.archived_at && !p.deleted_at && p.color === c).length;
  return COLORS.reduce<string>((best, c) => (count(c) < count(best) ? c : best), COLORS[0]);
}

// ---------- operations shared by REST and MCP ----------

function makeOps(store: NotesStore, tasks: TasksStore, projects: ProjectsStore, now: () => Date) {
  async function mustGet(id: string): Promise<NoteRow> {
    const note = await store.get(requireUuid(id));
    if (!note) throw new ApiError(404, 'Note not found');
    return note;
  }
  async function mustGetTask(id: string): Promise<TaskRow> {
    const task = await tasks.get(requireUuid(id, 'task'));
    if (!task) throw new ApiError(404, 'Task not found');
    return task;
  }
  async function mustGetProject(id: string): Promise<ProjectRow> {
    const project = await projects.get(requireUuid(id, 'project'));
    if (!project) throw new ApiError(404, 'Project not found');
    return project;
  }
  /** A project_id being saved must be one of the user's projects (archived ones are fine, Trash ones are not). */
  async function checkProject(patch: { project_id?: string | null }) {
    if (!patch.project_id) return;
    const project = await projects.get(patch.project_id);
    if (!project) throw new ApiError(400, 'Unknown project_id: list_projects shows the projects');
    if (project.deleted_at) throw new ApiError(400, 'That project is in the Trash: restore_project brings it back');
  }
  async function checkNameFree(name: string, exceptId?: string) {
    const key = normalizeText(name.trim());
    const clash = (await projects.listAll()).find((p) => p.id !== exceptId && !p.archived_at && !p.deleted_at && normalizeText(p.name.trim()) === key);
    if (clash) throw new ApiError(400, `A project named "${clash.name}" already exists (id ${clash.id})`);
  }
  return {
    // ---- tasks
    async listTasks(filters: TaskFilters) {
      const rows = filterAndSortTasks(await tasks.listAll(), filters);
      return { count: rows.length, tasks: rows.map(publicTask) };
    },
    async getTask(id: string) {
      return publicTask(await mustGetTask(id));
    },
    async createTask(body: unknown) {
      const fields = validateTask(body, 'create', now());
      await checkProject(fields);
      return publicTask(await tasks.insert(fields));
    },
    async updateTask(id: string, body: unknown) {
      const patch = validateTask(body, 'update', now());
      const task = await mustGetTask(id);
      await checkProject(patch);
      if (patch.done_at !== undefined && !!patch.done_at === !!task.done_at) delete patch.done_at; // keep the first done time
      const row = Object.keys(patch).length ? await tasks.update(task.id, patch) : task;
      if (!row) throw new ApiError(404, 'Task not found');
      return publicTask(row);
    },
    async trashTask(id: string) {
      const task = await mustGetTask(id);
      if (task.deleted_at) return publicTask(task);
      const row = await tasks.update(task.id, { deleted_at: now().toISOString() });
      if (!row) throw new ApiError(404, 'Task not found');
      return publicTask(row);
    },
    async restoreTask(id: string) {
      const task = await mustGetTask(id);
      if (!task.deleted_at) return publicTask(task);
      const row = await tasks.update(task.id, { deleted_at: null });
      if (!row) throw new ApiError(404, 'Task not found');
      return publicTask(row);
    },
    // ---- projects
    async listProjects(includeArchived: boolean, limit?: number, includeDeleted = false) {
      const rows = sortProjects(await projects.listAll(), includeArchived, limit, includeDeleted);
      return { count: rows.length, projects: rows.map(publicProject) };
    },
    async getProject(id: string) {
      return publicProject(await mustGetProject(id));
    },
    async createProject(body: unknown) {
      const fields = validateProject(body, 'create', now());
      await checkNameFree(fields.name!);
      fields.color ??= pickProjectColor(await projects.listAll());
      return publicProject(await projects.insert(fields));
    },
    async updateProject(id: string, body: unknown) {
      const patch = validateProject(body, 'update', now());
      const project = await mustGetProject(id);
      // An active project's name must be free (checked on rename, and when un-archiving).
      const willBeActive = !project.deleted_at && (patch.archived_at !== undefined ? !patch.archived_at : !project.archived_at);
      const unarchiving = !!project.archived_at && patch.archived_at === null;
      if (willBeActive && (patch.name !== undefined || unarchiving)) {
        await checkNameFree(patch.name ?? project.name, project.id);
      }
      if (patch.archived_at !== undefined && !!patch.archived_at === !!project.archived_at) delete patch.archived_at;
      const row = Object.keys(patch).length ? await projects.update(project.id, patch) : project;
      if (!row) throw new ApiError(404, 'Project not found');
      return publicProject(row);
    },
    /** To the Trash. Its notes and tasks keep it, so restoring brings everything back. */
    async trashProject(id: string) {
      const project = await mustGetProject(id);
      if (project.deleted_at) return publicProject(project);
      const row = await projects.update(project.id, { deleted_at: now().toISOString() });
      if (!row) throw new ApiError(404, 'Project not found');
      return publicProject(row);
    },
    async restoreProject(id: string) {
      const project = await mustGetProject(id);
      if (!project.deleted_at) return publicProject(project);
      if (!project.archived_at) await checkNameFree(project.name, project.id);
      const row = await projects.update(project.id, { deleted_at: null });
      if (!row) throw new ApiError(404, 'Project not found');
      return publicProject(row);
    },
    // ---- notes
    async list(filters: ListFilters) {
      const rows = filterAndSort(await store.listAll(), filters);
      return { count: rows.length, notes: rows.map(publicNote) };
    },
    async get(id: string) {
      return publicNote(await mustGet(id));
    },
    async create(body: unknown) {
      const fields = validateFields(body, 'create');
      await checkProject(fields);
      fields.color ??= pickColor(await store.listAll());
      return publicNote(await store.insert(fields));
    },
    async update(id: string, body: unknown) {
      const patch = validateFields(body, 'update');
      await mustGet(id);
      await checkProject(patch);
      const row = await store.update(requireUuid(id), patch);
      if (!row) throw new ApiError(404, 'Note not found');
      return publicNote(row);
    },
    async trash(id: string) {
      const note = await mustGet(id);
      if (note.deleted_at) return publicNote(note);
      const row = await store.update(note.id, { deleted_at: now().toISOString(), on_desktop: false });
      if (!row) throw new ApiError(404, 'Note not found');
      return publicNote(row);
    },
    async restore(id: string) {
      const note = await mustGet(id);
      if (!note.deleted_at) return publicNote(note);
      const row = await store.update(note.id, { deleted_at: null });
      if (!row) throw new ApiError(404, 'Note not found');
      return publicNote(row);
    },
  };
}

// ---------- MCP ----------

const noteIdSchema = {
  type: 'object',
  properties: { id: { type: 'string', description: 'The note id (UUID).' } },
  required: ['id'],
  additionalProperties: false,
};

const writableProps = {
  title: { type: 'string', maxLength: TITLE_MAX, description: 'Note title (Hebrew or English).' },
  content: {
    type: 'string',
    maxLength: CONTENT_MAX,
    description:
      'Note body as plain text. Line breaks allowed. A line starting with "☐ " is an open checkbox, "☑ " a ticked one. ' +
      'Changing it removes any bold/lists/alignment the user added in the apps.',
  },
  color: { type: 'string', enum: [...COLORS], description: 'Note color.' },
  pinned: { type: 'boolean', description: 'Pinned notes show at the top of the iPhone app.' },
  on_desktop: { type: 'boolean', description: 'Show the note as a widget on the Windows desktop.' },
  project_id: {
    type: 'string',
    description: 'Optional: the project (UUID from list_projects) the note belongs to; "" = no project.',
  },
};

const taskIdSchema = {
  type: 'object',
  properties: { id: { type: 'string', description: 'The task id (UUID).' } },
  required: ['id'],
  additionalProperties: false,
};

const taskProps = {
  title: { type: 'string', maxLength: TITLE_MAX, description: 'What to do (Hebrew or English).' },
  details: { type: 'string', maxLength: TASK_DETAILS_MAX, description: 'Optional extra text.' },
  due_date: {
    type: 'string',
    description: 'Optional due date as YYYY-MM-DD (a plain date, no time); "" = no date.',
  },
  project_id: { type: 'string', description: 'Optional project UUID from list_projects; "" = no project.' },
  done: { type: 'boolean', description: 'true = mark done, false = open again.' },
  remind_at: {
    type: 'string',
    description:
      'Optional reminder: a phone notification at this date and time, with the user\'s UTC offset ' +
      '(e.g. 2026-12-24T09:00:00+02:00). It goes off once (Windows too); reminders at the same time come as one notification. "" = no reminder.',
  },
};

const projectProps = {
  name: { type: 'string', maxLength: PROJECT_NAME_MAX, description: 'Project name.' },
  color: { type: 'string', enum: [...COLORS], description: 'Project color.' },
};

const listLimit = { type: 'integer', minimum: 1, maximum: 200, description: 'Max items to return (default 50).' };

export const MCP_TOOLS = [
  {
    name: 'list_notes',
    title: 'List or search notes',
    description:
      'List or search DriftNote notes. Pinned first, then most recently edited. Trash is excluded unless trash=true. ' +
      'q matches every word (case-insensitive, Hebrew or English) in title or content.',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: 'Search words; every word must appear.' },
        color: { type: 'string', enum: [...COLORS] },
        pinned: { type: 'boolean' },
        on_desktop: { type: 'boolean' },
        trash: { type: 'boolean', description: 'true = list only notes in the Trash.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Max notes to return (default 50).' },
        project_id: { type: 'string', description: 'Only notes of this project (UUID), or "none" for notes without one.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'get_note',
    title: 'Get a note',
    description: 'Get one note by id, including its full content.',
    inputSchema: noteIdSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'create_note',
    title: 'Create a note',
    description: 'Create a new note. Needs a title or content. Without a color, it gets one that is not in use yet.',
    inputSchema: { type: 'object', properties: writableProps, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'update_note',
    title: 'Update a note',
    description:
      'Change a note. Send only the fields to change. title and content REPLACE the old text, ' +
      'so to add text, get the note first and send the full new text.',
    inputSchema: {
      type: 'object',
      properties: { id: noteIdSchema.properties.id, ...writableProps },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'delete_note',
    title: 'Delete a note (to Trash)',
    description: 'Move a note to the Trash. It can be restored with restore_note. Confirm with the user first.',
    inputSchema: noteIdSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'restore_note',
    title: 'Restore a note from Trash',
    description: 'Restore a note from the Trash.',
    inputSchema: noteIdSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'list_tasks',
    title: 'List or search tasks',
    description:
      'List or search tasks (the Reminders list). By default only open tasks, soonest due date first, tasks without a date last. ' +
      'Dates are plain dates (YYYY-MM-DD) in the user\'s calendar; to find tasks due today or overdue, use due_to with today\'s date.',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: 'Search words; every word must appear in the title or details.' },
        status: { type: 'string', enum: ['open', 'done', 'all'], description: 'Default open.' },
        due_from: { type: 'string', description: 'Only tasks due on or after this date (YYYY-MM-DD).' },
        due_to: { type: 'string', description: 'Only tasks due on or before this date (YYYY-MM-DD).' },
        project_id: { type: 'string', description: 'Only tasks of this project (UUID), or "none" for tasks without one.' },
        trash: { type: 'boolean', description: 'true = list only tasks in the Trash.' },
        limit: listLimit,
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'get_task',
    title: 'Get a task',
    description: 'Get one task by id.',
    inputSchema: taskIdSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'create_task',
    title: 'Create a task',
    description: 'Create a task in the Reminders list. Needs a title. due_date and project_id are optional.',
    inputSchema: {
      type: 'object',
      properties: { title: taskProps.title, details: taskProps.details, due_date: taskProps.due_date, project_id: taskProps.project_id, remind_at: taskProps.remind_at },
      required: ['title'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'update_task',
    title: 'Update or complete a task',
    description:
      'Change a task: send only the fields to change. done=true marks it done, done=false opens it again. ' +
      'title and details REPLACE the old text.',
    inputSchema: {
      type: 'object',
      properties: { id: taskIdSchema.properties.id, ...taskProps },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'delete_task',
    title: 'Delete a task (to Trash)',
    description: 'Move a task to the Trash. It can be restored with restore_task. Confirm with the user first.',
    inputSchema: taskIdSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'restore_task',
    title: 'Restore a task from Trash',
    description: 'Restore a task from the Trash.',
    inputSchema: taskIdSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'list_projects',
    title: 'List projects',
    description: 'List the user\'s projects (name, color). Notes and tasks can belong to a project. Archived projects are hidden unless include_archived=true; Trash ones are not listed.',
    inputSchema: {
      type: 'object',
      properties: { include_archived: { type: 'boolean' }, limit: listLimit },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'create_project',
    title: 'Create a project',
    description: 'Create a project. Needs a name that no active project has. Without a color, it gets one that is not in use yet.',
    inputSchema: { type: 'object', properties: projectProps, required: ['name'], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'update_project',
    title: 'Rename, recolor or archive a project',
    description:
      'Change a project: name, color, or archived (true hides it from the filter, false brings it back). ' +
      'Archiving never deletes anything: its notes and tasks keep it. To remove a project, use delete_project.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The project id (UUID).' },
        ...projectProps,
        archived: { type: 'boolean' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'delete_project',
    title: 'Delete a project (to Trash)',
    description:
      'Move a project to the Trash. Its notes and tasks are not deleted and keep it, so restore_project brings everything back. ' +
      'Confirm with the user first.',
    inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'The project id (UUID).' } }, required: ['id'], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'restore_project',
    title: 'Restore a project from Trash',
    description: 'Restore a project from the Trash by its id.',
    inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'The project id (UUID).' } }, required: ['id'], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function rpcResult(id: JsonRpcMessage['id'], result: unknown) {
  return { jsonrpc: '2.0', id, result };
}
function rpcError(id: JsonRpcMessage['id'], code: number, message: string) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

function toolResult(data: unknown) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
    isError: false,
  };
}
function toolError(message: string) {
  return { content: [{ type: 'text', text: message }], isError: true };
}

async function callTool(ops: ReturnType<typeof makeOps>, name: string, args: Record<string, unknown>) {
  const { id, ...rest } = args;
  switch (name) {
    case 'list_notes': {
      const filters = parseFilters(rest);
      if (filters.include_deleted) delete filters.include_deleted;
      if (filters.limit && filters.limit > 200) filters.limit = 200;
      return ops.list(filters);
    }
    case 'get_note':
      return ops.get(id as string);
    case 'create_note':
      return ops.create(args);
    case 'update_note':
      return ops.update(id as string, rest);
    case 'delete_note':
      return ops.trash(id as string);
    case 'restore_note':
      return ops.restore(id as string);
    case 'list_tasks': {
      const filters = parseTaskFilters(rest);
      delete filters.include_deleted;
      if (filters.limit && filters.limit > 200) filters.limit = 200;
      return ops.listTasks(filters);
    }
    case 'get_task':
      return ops.getTask(id as string);
    case 'create_task':
      return ops.createTask(rest);
    case 'update_task':
      return ops.updateTask(id as string, rest);
    case 'delete_task':
      return ops.trashTask(id as string);
    case 'restore_task':
      return ops.restoreTask(id as string);
    case 'list_projects': {
      const includeArchived = given(rest, 'include_archived') ? parseBool(rest.include_archived, 'include_archived') : false;
      const limit = given(rest, 'limit') ? Math.min(parseLimit(rest.limit), 200) : undefined;
      return ops.listProjects(includeArchived, limit);
    }
    case 'create_project':
      return ops.createProject(rest);
    case 'update_project':
      return ops.updateProject(id as string, rest);
    case 'delete_project':
      return ops.trashProject(id as string);
    case 'restore_project':
      return ops.restoreProject(id as string);
    default:
      throw new ApiError(404, `Unknown tool: ${name}`);
  }
}

async function handleRpc(ops: ReturnType<typeof makeOps>, msg: JsonRpcMessage): Promise<unknown | null> {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
    return rpcError(msg?.id ?? null, -32600, 'Invalid JSON-RPC request');
  }
  const isNotification = msg.id === undefined || msg.id === null;
  if (!msg.method) return null; // a response from the client; nothing to do
  if (isNotification) return null; // notifications/initialized, notifications/cancelled, ...

  switch (msg.method) {
    case 'initialize': {
      const requested = String(msg.params?.protocolVersion ?? '');
      const protocolVersion = MCP_PROTOCOL_VERSIONS.includes(requested) ? requested : MCP_PROTOCOL_VERSIONS[0];
      return rpcResult(msg.id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          'DriftNote is the user\'s personal sticky notes, synced to their iPhone and Windows desktop. ' +
          'Notes may be in Hebrew or English. Deleting moves a note to the Trash; ask before deleting. ' +
          'It also has tasks (the Reminders list: a title, an optional due date, done or open) and projects ' +
          '(a name and a color) that notes and tasks can belong to. Due dates are plain dates (YYYY-MM-DD). ' +
          'A task can have a reminder (remind_at, a time with the user\'s UTC offset): a notification on their phone. ' +
          'In note text, lines starting with "☐ " / "☑ " are checklist items (open / ticked).',
      });
    }
    case 'ping':
      return rpcResult(msg.id, {});
    case 'tools/list':
      return rpcResult(msg.id, { tools: MCP_TOOLS });
    case 'tools/call': {
      const name = String(msg.params?.name ?? '');
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      if (!MCP_TOOLS.some((t) => t.name === name)) return rpcError(msg.id, -32602, `Unknown tool: ${name}`);
      if (typeof args !== 'object' || args === null || Array.isArray(args)) {
        return rpcResult(msg.id, toolError('arguments must be an object'));
      }
      try {
        return rpcResult(msg.id, toolResult(await callTool(ops, name, args)));
      } catch (e) {
        if (e instanceof ApiError) return rpcResult(msg.id, toolError(e.message));
        console.error('tool error', e);
        return rpcResult(msg.id, toolError('Server error while running the tool. Try again.'));
      }
    }
    default:
      return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}

// ---------- router ----------

/** Path inside the function: strips everything up to and including "/notes-api". */
export function routePath(pathname: string): string {
  const i = pathname.indexOf('/notes-api');
  let p = i >= 0 ? pathname.slice(i + '/notes-api'.length) : pathname;
  if (!p.startsWith('/')) p = '/' + p;
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  return p;
}

async function readJson(req: Request): Promise<unknown> {
  const text = await req.text();
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError(400, 'Body is not valid JSON');
  }
}

export function createHandler(opts: HandlerOptions): (req: Request) => Promise<Response> {
  const ops = makeOps(opts.store, opts.tasks, opts.projects, opts.now ?? (() => new Date()));
  const openapi = buildOpenApi(opts.publicBaseUrl);

  async function authorized(req: Request, pathKey: string | null): Promise<boolean> {
    const given = bearerToken(req) ?? pathKey;
    if (!given || !opts.apiKey) return false;
    return safeEqual(given, opts.apiKey);
  }

  return async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = routePath(url.pathname);
    const method = req.method.toUpperCase();

    if (method === 'OPTIONS') return empty(204);

    try {
      if (path === '/openapi.json' && method === 'GET') return json(openapi);
      if (path === '/' && method === 'GET') return json({ name: 'DriftNote API', ok: true });

      // ---- MCP ----
      const mcp = path.match(/^\/mcp(?:\/([^/]+))?$/);
      if (mcp) {
        if (!(await authorized(req, mcp[1] ? decodeURIComponent(mcp[1]) : null))) {
          return errorResponse(401, 'Missing or wrong API key');
        }
        if (method !== 'POST') return empty(405, { Allow: 'POST, OPTIONS' });
        let body: unknown;
        try {
          body = JSON.parse(await req.text());
        } catch {
          return json(rpcError(null, -32700, 'Parse error'), 400);
        }
        const messages = Array.isArray(body) ? body : [body];
        const replies = [];
        for (const m of messages) {
          const r = await handleRpc(ops, m as JsonRpcMessage);
          if (r) replies.push(r);
        }
        if (replies.length === 0) return empty(202);
        return json(Array.isArray(body) ? replies : replies[0]);
      }

      // ---- REST ----
      if (path === '/notes' || path.startsWith('/notes/')) {
        if (!(await authorized(req, null))) return errorResponse(401, 'Missing or wrong API key');
        const parts = path.split('/').filter(Boolean); // ['notes', id?, 'restore'?]
        const id = parts[1];

        if (parts.length === 1) {
          if (method === 'GET') return json(await ops.list(parseFilters(Object.fromEntries(url.searchParams))));
          if (method === 'POST') return json(await ops.create(await readJson(req)), 201);
          return empty(405, { Allow: 'GET, POST, OPTIONS' });
        }
        if (parts.length === 2) {
          if (method === 'GET') return json(await ops.get(id));
          if (method === 'PATCH') return json(await ops.update(id, await readJson(req)));
          if (method === 'DELETE') return json(await ops.trash(id));
          return empty(405, { Allow: 'GET, PATCH, DELETE, OPTIONS' });
        }
        if (parts.length === 3 && parts[2] === 'restore') {
          if (method === 'POST') return json(await ops.restore(id));
          return empty(405, { Allow: 'POST, OPTIONS' });
        }
      }

      if (path === '/tasks' || path.startsWith('/tasks/')) {
        if (!(await authorized(req, null))) return errorResponse(401, 'Missing or wrong API key');
        const parts = path.split('/').filter(Boolean); // ['tasks', id?, 'restore'?]
        const id = parts[1];
        if (parts.length === 1) {
          if (method === 'GET') return json(await ops.listTasks(parseTaskFilters(Object.fromEntries(url.searchParams))));
          if (method === 'POST') return json(await ops.createTask(await readJson(req)), 201);
          return empty(405, { Allow: 'GET, POST, OPTIONS' });
        }
        if (parts.length === 2) {
          if (method === 'GET') return json(await ops.getTask(id));
          if (method === 'PATCH') return json(await ops.updateTask(id, await readJson(req)));
          if (method === 'DELETE') return json(await ops.trashTask(id));
          return empty(405, { Allow: 'GET, PATCH, DELETE, OPTIONS' });
        }
        if (parts.length === 3 && parts[2] === 'restore') {
          if (method === 'POST') return json(await ops.restoreTask(id));
          return empty(405, { Allow: 'POST, OPTIONS' });
        }
      }

      if (path === '/projects' || path.startsWith('/projects/')) {
        if (!(await authorized(req, null))) return errorResponse(401, 'Missing or wrong API key');
        const parts = path.split('/').filter(Boolean); // ['projects', id?, 'restore'?]
        if (parts.length === 1) {
          if (method === 'GET') {
            const q = Object.fromEntries(url.searchParams);
            const includeArchived = given(q, 'include_archived') ? parseBool(q.include_archived, 'include_archived') : false;
            const includeDeleted = given(q, 'include_deleted') ? parseBool(q.include_deleted, 'include_deleted') : false;
            return json(await ops.listProjects(includeArchived, given(q, 'limit') ? parseLimit(q.limit) : undefined, includeDeleted));
          }
          if (method === 'POST') return json(await ops.createProject(await readJson(req)), 201);
          return empty(405, { Allow: 'GET, POST, OPTIONS' });
        }
        if (parts.length === 2) {
          if (method === 'GET') return json(await ops.getProject(parts[1]));
          if (method === 'PATCH') return json(await ops.updateProject(parts[1], await readJson(req)));
          if (method === 'DELETE') return json(await ops.trashProject(parts[1]));
          return empty(405, { Allow: 'GET, PATCH, DELETE, OPTIONS' });
        }
        if (parts.length === 3 && parts[2] === 'restore') {
          if (method === 'POST') return json(await ops.restoreProject(parts[1]));
          return empty(405, { Allow: 'POST, OPTIONS' });
        }
      }

      return errorResponse(404, 'Not found');
    } catch (e) {
      if (e instanceof ApiError) return errorResponse(e.status, e.message);
      console.error('request failed', e);
      return errorResponse(500, 'Server error');
    }
  };
}
