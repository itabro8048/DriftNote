// DriftNote notes API: REST (ChatGPT Custom GPT Actions) + MCP (Gemini) over one handler.
// Pure logic with an injected store, so it runs in Deno (Supabase Edge) and in Node tests.

import { buildOpenApi } from './openapi.ts';

export const COLORS = ['yellow', 'green', 'pink', 'purple', 'blue', 'gray', 'charcoal'] as const;
export const TITLE_MAX = 500;
export const CONTENT_MAX = 50000;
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
}

/** Storage used by the handler. Every method is scoped to the owner by the implementation. */
export interface NotesStore {
  listAll(): Promise<NoteRow[]>;
  get(id: string): Promise<NoteRow | null>;
  insert(fields: NotePatch): Promise<NoteRow>;
  update(id: string, patch: NotePatch): Promise<NoteRow | null>;
}

export interface HandlerOptions {
  store: NotesStore;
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

function requireUuid(id: unknown): string {
  if (typeof id !== 'string' || !UUID_RE.test(id)) throw new ApiError(400, 'id must be a note UUID');
  return id.toLowerCase();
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
  const allowed = ['title', 'content', 'color', 'pinned', 'on_desktop'];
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

  if (mode === 'create') {
    if (!(out.title || '').trim() && !(out.content || '').trim()) {
      throw new ApiError(400, 'A new note needs a title or content');
    }
  } else if (Object.keys(out).length === 0) {
    throw new ApiError(400, 'Nothing to update: send title, content, color, pinned or on_desktop');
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
  if (src.limit !== undefined && src.limit !== '') {
    const n = Number(src.limit);
    if (!Number.isInteger(n) || n < 1 || n > MAX_LIMIT) {
      throw new ApiError(400, `limit must be a whole number from 1 to ${MAX_LIMIT}`);
    }
    f.limit = n;
  }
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
    in_trash: !!n.deleted_at,
    deleted_at: n.deleted_at,
    created_at: n.created_at,
    updated_at: n.updated_at,
  };
}

// ---------- operations shared by REST and MCP ----------

function makeOps(store: NotesStore, now: () => Date) {
  async function mustGet(id: string): Promise<NoteRow> {
    const note = await store.get(requireUuid(id));
    if (!note) throw new ApiError(404, 'Note not found');
    return note;
  }
  return {
    async list(filters: ListFilters) {
      const rows = filterAndSort(await store.listAll(), filters);
      return { count: rows.length, notes: rows.map(publicNote) };
    },
    async get(id: string) {
      return publicNote(await mustGet(id));
    },
    async create(body: unknown) {
      const fields = validateFields(body, 'create');
      fields.color ??= pickColor(await store.listAll());
      return publicNote(await store.insert(fields));
    },
    async update(id: string, body: unknown) {
      const patch = validateFields(body, 'update');
      await mustGet(id);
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
    description: 'Note body as plain text. Line breaks allowed. Changing it removes any bold/lists/alignment the user added in the apps.',
  },
  color: { type: 'string', enum: [...COLORS], description: 'Note color.' },
  pinned: { type: 'boolean', description: 'Pinned notes show at the top of the iPhone app.' },
  on_desktop: { type: 'boolean', description: 'Show the note as a widget on the Windows desktop.' },
};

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
          'Notes may be in Hebrew or English. Deleting moves a note to the Trash; ask before deleting.',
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
  const ops = makeOps(opts.store, opts.now ?? (() => new Date()));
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

      return errorResponse(404, 'Not found');
    } catch (e) {
      if (e instanceof ApiError) return errorResponse(e.status, e.message);
      console.error('request failed', e);
      return errorResponse(500, 'Server error');
    }
  };
}
