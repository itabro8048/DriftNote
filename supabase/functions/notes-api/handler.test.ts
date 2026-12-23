// Run with: npm test   (Node 24 runs TypeScript directly)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHandler, normalizeText, routePath, safeEqual } from './handler.ts';
import { memoryStore } from './memory-store.ts';

const KEY = 'k'.repeat(64);
const BASE = 'https://abc.supabase.co/functions/v1/notes-api';

function setup() {
  const store = memoryStore();
  const handle = createHandler({ store, apiKey: KEY, publicBaseUrl: BASE });
  async function call(method: string, path: string, body?: unknown, auth: string | null = KEY) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (auth) headers.authorization = `Bearer ${auth}`;
    const res = await handle(
      new Request(`http://localhost/functions/v1/notes-api${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
  }
  return { store, call, handle };
}

test('routePath strips the function prefix', () => {
  assert.equal(routePath('/functions/v1/notes-api/notes/1'), '/notes/1');
  assert.equal(routePath('/notes-api/mcp'), '/mcp');
  assert.equal(routePath('/notes-api'), '/');
  assert.equal(routePath('/notes-api/notes/'), '/notes');
  assert.equal(routePath('/notes'), '/notes');
});

test('safeEqual', async () => {
  assert.equal(await safeEqual('abc', 'abc'), true);
  assert.equal(await safeEqual('abc', 'abd'), false);
  assert.equal(await safeEqual('abc', 'abcd'), false);
});

test('normalizeText removes niqqud and case', () => {
  assert.equal(normalizeText('שָׁלוֹם World'), 'שלום world');
});

test('normalizeText treats maqaf, gershayim and geresh as - " \'', () => {
  assert.equal(normalizeText('תל־אביב'), 'תל-אביב');
  assert.equal(normalizeText('צה״ל'), 'צה"ל');
  assert.equal(normalizeText('ג׳ירפה'), "ג'ירפה");
  assert.equal(normalizeText('“quote” – dash'), '"quote" - dash');
});

test('auth: missing or wrong key is 401, openapi is public', async () => {
  const { call } = setup();
  assert.equal((await call('GET', '/notes', undefined, null)).status, 401);
  assert.equal((await call('GET', '/notes', undefined, 'wrong')).status, 401);
  const spec = await call('GET', '/openapi.json', undefined, null);
  assert.equal(spec.status, 200);
  assert.equal(spec.body.openapi, '3.1.0');
  assert.equal(spec.body.servers[0].url, BASE);
  const ops = Object.values(spec.body.paths).flatMap((p) => Object.values(p as object));
  for (const op of ops as Array<{ operationId: string; description: string }>) {
    assert.ok(op.operationId);
    assert.ok(op.description.length < 300, op.operationId);
  }
  assert.equal(spec.body.paths['/notes/{id}'].delete['x-openai-isConsequential'], true);
});

test('CORS preflight', async () => {
  const { handle } = setup();
  const res = await handle(new Request(`${BASE}/notes`, { method: 'OPTIONS' }));
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
});

test('REST CRUD, search, trash and restore', async () => {
  const { call } = setup();
  const a = await call('POST', '/notes', { title: 'קניות לשבת', content: 'חלה, יין\nMilk', color: 'green' });
  assert.equal(a.status, 201);
  assert.equal(a.body.color, 'green');
  const b = await call('POST', '/notes', { title: 'Work', content: 'Call Dana' });
  await call('PATCH', `/notes/${b.body.id}`, { pinned: true });

  let list = await call('GET', '/notes');
  assert.equal(list.body.count, 2);
  assert.equal(list.body.notes[0].id, b.body.id, 'pinned first');

  list = await call('GET', `/notes?q=${encodeURIComponent('יין milk')}`);
  assert.deepEqual(list.body.notes.map((n: { id: string }) => n.id), [a.body.id]);
  list = await call('GET', `/notes?q=${encodeURIComponent('יין nothing')}`);
  assert.equal(list.body.count, 0);
  list = await call('GET', '/notes?color=green&limit=1');
  assert.equal(list.body.count, 1);

  const upd = await call('PATCH', `/notes/${a.body.id}`, { content: 'new', color: 'blue' });
  assert.equal(upd.body.content, 'new');
  assert.equal(upd.body.title, 'קניות לשבת');

  const del = await call('DELETE', `/notes/${a.body.id}`);
  assert.equal(del.body.in_trash, true);
  assert.equal((await call('GET', '/notes')).body.count, 1);
  assert.equal((await call('GET', '/notes?trash=true')).body.count, 1);
  assert.equal((await call('GET', '/notes?include_deleted=true')).body.count, 2);

  const res = await call('POST', `/notes/${a.body.id}/restore`);
  assert.equal(res.body.in_trash, false);
  assert.equal((await call('GET', '/notes')).body.count, 2);
});

test('charcoal color, and AI text edits drop app formatting', async () => {
  const { call, store } = setup();
  const n = await call('POST', '/notes', { title: 'Dark', content: 'hello', color: 'charcoal' });
  assert.equal(n.status, 201);
  assert.equal(n.body.has_formatting, false);
  // the apps saved formatting
  await store.update(n.body.id, { content: 'hello', content_html: '<div><b>hello</b></div>' });
  assert.equal((await call('GET', `/notes/${n.body.id}`)).body.has_formatting, true);
  // a color change keeps it
  assert.equal((await call('PATCH', `/notes/${n.body.id}`, { color: 'blue' })).body.has_formatting, true);
  // the API can't write HTML
  assert.equal((await call('PATCH', `/notes/${n.body.id}`, { content_html: '<b>x</b>' })).status, 400);
  // a plain-text edit replaces the formatted body
  const edited = await call('PATCH', `/notes/${n.body.id}`, { content: 'hello world' });
  assert.equal(edited.body.has_formatting, false);
});

test('REST validation', async () => {
  const { call } = setup();
  assert.equal((await call('POST', '/notes', { title: '' })).status, 400);
  assert.equal((await call('POST', '/notes', { title: 'x', color: 'red' })).status, 400);
  assert.equal((await call('POST', '/notes', { title: 'x'.repeat(501) })).status, 400);
  assert.equal((await call('POST', '/notes', { title: 'x', user_id: 'evil' })).status, 400);
  assert.equal((await call('GET', '/notes/not-a-uuid')).status, 400);
  assert.equal((await call('GET', `/notes/${crypto.randomUUID()}`)).status, 404);
  assert.equal((await call('GET', '/notes?limit=0')).status, 400);
  const n = await call('POST', '/notes', { title: 'x' });
  assert.equal((await call('PATCH', `/notes/${n.body.id}`, {})).status, 400);
  assert.equal((await call('GET', '/nothing')).status, 404);
});

test('MCP handshake, tools and errors', async () => {
  const { call, handle } = setup();
  const rpc = (msg: unknown, auth: string | null = KEY, path = '/mcp') => call('POST', path, msg, auth);

  const init = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  assert.equal(init.status, 200);
  assert.equal(init.body.result.protocolVersion, '2025-06-18');
  const init2 = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
  assert.equal(init2.body.result.protocolVersion, '2025-11-25');

  const notif = await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notif.status, 202);
  assert.equal(notif.body, null);

  const get = await handle(new Request(`${BASE}/mcp`, { headers: { authorization: `Bearer ${KEY}` } }));
  assert.equal(get.status, 405);

  assert.equal((await rpc({ jsonrpc: '2.0', id: 2, method: 'ping' })).body.result !== undefined, true);
  const tools = await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  assert.equal(tools.body.result.tools.length, 6);

  const created = await rpc({
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'create_note', arguments: { title: 'From Gemini', color: 'pink' } },
  });
  assert.equal(created.body.result.isError, false);
  const id = created.body.result.structuredContent.id;

  const bad = await rpc({
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'update_note', arguments: { id, color: 'red' } },
  });
  assert.equal(bad.body.result.isError, true);

  const del = await rpc({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'delete_note', arguments: { id } } });
  assert.equal(del.body.result.structuredContent.in_trash, true);
  const restore = await rpc({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'restore_note', arguments: { id } } });
  assert.equal(restore.body.result.structuredContent.in_trash, false);

  const list = await rpc({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'list_notes', arguments: { q: 'gemini' } } });
  assert.equal(list.body.result.structuredContent.count, 1);

  assert.equal((await rpc({ jsonrpc: '2.0', id: 9, method: 'nope' })).body.error.code, -32601);
  assert.equal((await rpc({ jsonrpc: '2.0', id: 10, method: 'tools/list' }, null)).status, 401);

  // key in the URL path (for clients that can't send headers)
  const viaPath = await rpc({ jsonrpc: '2.0', id: 11, method: 'tools/list' }, null, `/mcp/${KEY}`);
  assert.equal(viaPath.status, 200);
  assert.equal((await rpc({ jsonrpc: '2.0', id: 12, method: 'tools/list' }, null, '/mcp/wrong')).status, 401);
  // the path key is only for MCP
  assert.equal((await call('GET', `/notes/${KEY}`, undefined, null)).status, 401);
});

test('a new note without a color gets one that is not in use', async () => {
  const { call } = setup();
  const colors: string[] = [];
  let last = '';
  for (let i = 0; i < 7; i++) {
    const { body } = await call('POST', '/notes', { title: `n${i}` });
    colors.push(body.color);
    last = body.id;
  }
  assert.equal(new Set(colors).size, 7);
  // a color is free again once its note is in the Trash
  await call('DELETE', `/notes/${last}`);
  assert.equal((await call('POST', '/notes', { title: 'again' })).body.color, colors[6]);
  // an explicit color always wins
  assert.equal((await call('POST', '/notes', { title: 'x', color: 'pink' })).body.color, 'pink');
});
