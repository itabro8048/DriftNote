// Run with: npm test   (Node 24 runs TypeScript directly)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHandler, isPlainDate, parseDateTime, MCP_TOOLS, normalizeText, routePath, safeEqual } from './handler.ts';
import { memoryProjectsStore, memoryStore, memoryTasksStore } from './memory-store.ts';

const KEY = 'k'.repeat(64);
const BASE = 'https://abc.supabase.co/functions/v1/notes-api';

function setup(now?: () => Date) {
  const store = memoryStore();
  const tasks = memoryTasksStore();
  const projects = memoryProjectsStore();
  const handle = createHandler({ store, tasks, projects, apiKey: KEY, publicBaseUrl: BASE, now });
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
  return { store, tasks, projects, call, handle };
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
  assert.equal(tools.body.result.tools.length, 17);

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

// ---------- tasks and projects ----------

test('the original six note tools keep their names, and no tool uses a two-type field (Gemini)', () => {
  const names = MCP_TOOLS.map((t) => t.name);
  assert.deepEqual(names.slice(0, 6), ['list_notes', 'get_note', 'create_note', 'update_note', 'delete_note', 'restore_note']);
  assert.ok(!JSON.stringify(MCP_TOOLS).includes('"type":["'));
});

test('isPlainDate accepts only real calendar dates', () => {
  assert.equal(isPlainDate('2026-12-31'), true);
  assert.equal(isPlainDate('2028-02-29'), true);
  assert.equal(isPlainDate('2027-02-29'), false);
  assert.equal(isPlainDate('2026-13-01'), false);
  assert.equal(isPlainDate('2026-12-31T10:00'), false);
});

test('projects: create, unique active names, archive keeps notes and tasks, un-archive', async () => {
  const { call } = setup();
  const p = await call('POST', '/projects', { name: 'Garden' });
  assert.equal(p.status, 201);
  assert.equal(p.body.archived, false);
  assert.ok(p.body.color);
  assert.equal((await call('POST', '/projects', { name: ' garden ' })).status, 400); // same name
  assert.equal((await call('POST', '/projects', { name: '   ' })).status, 400);
  assert.equal((await call('POST', '/projects', { name: 'X', color: 'red' })).status, 400);
  const second = await call('POST', '/projects', {});
  assert.equal(second.status, 400);
  // a second project gets a different color
  const home = await call('POST', '/projects', { name: 'Home' });
  assert.notEqual(home.body.color, p.body.color);

  const note = await call('POST', '/notes', { title: 'Seeds', project_id: p.body.id });
  assert.equal(note.body.project_id, p.body.id);
  const task = await call('POST', '/tasks', { title: 'Plant', project_id: p.body.id });
  assert.equal(task.body.project_id, p.body.id);

  const arch = await call('PATCH', `/projects/${p.body.id}`, { archived: true });
  assert.equal(arch.body.archived, true);
  assert.equal((await call('GET', '/projects')).body.count, 1);
  assert.equal((await call('GET', '/projects?include_archived=true')).body.count, 2);
  assert.equal((await call('GET', `/notes/${note.body.id}`)).body.project_id, p.body.id); // kept
  assert.equal((await call('GET', `/tasks/${task.body.id}`)).body.project_id, p.body.id); // kept

  // while it's archived, the name is free; bringing it back then clashes
  const again = await call('POST', '/projects', { name: 'Garden' });
  assert.equal(again.status, 201);
  assert.equal((await call('PATCH', `/projects/${p.body.id}`, { archived: false })).status, 400);
  assert.equal((await call('PATCH', `/projects/${p.body.id}`, { name: 'Old garden', archived: false })).body.archived, false);
});

test('projects: Trash keeps notes and tasks, restore, name clash, no new links while in Trash', async () => {
  const { call } = setup();
  const p = await call('POST', '/projects', { name: 'Garden' });
  const note = await call('POST', '/notes', { title: 'Seeds', project_id: p.body.id });
  const task = await call('POST', '/tasks', { title: 'Plant', project_id: p.body.id });
  const del = await call('DELETE', `/projects/${p.body.id}`);
  assert.equal(del.status, 200);
  assert.equal(del.body.in_trash, true);
  assert.ok(del.body.deleted_at);
  assert.equal((await call('DELETE', `/projects/${p.body.id}`)).body.deleted_at, del.body.deleted_at); // twice is fine
  assert.equal((await call('GET', '/projects?include_archived=true')).body.count, 0);
  assert.equal((await call('GET', '/projects?include_deleted=true')).body.count, 1);
  assert.equal((await call('GET', `/notes/${note.body.id}`)).body.project_id, p.body.id); // kept
  assert.equal((await call('GET', `/tasks/${task.body.id}`)).body.project_id, p.body.id); // kept
  assert.equal((await call('POST', '/tasks', { title: 'x', project_id: p.body.id })).status, 400); // in Trash
  // the name is free while it's in the Trash; restoring then clashes
  const again = await call('POST', '/projects', { name: 'garden' });
  assert.equal(again.status, 201);
  assert.equal((await call('POST', `/projects/${p.body.id}/restore`)).status, 400);
  await call('PATCH', `/projects/${again.body.id}`, { name: 'Yard' });
  const back = await call('POST', `/projects/${p.body.id}/restore`);
  assert.equal(back.status, 200);
  assert.equal(back.body.in_trash, false);
  assert.equal((await call('GET', '/projects')).body.count, 2);
  assert.equal((await call('GET', `/projects/${p.body.id}/restore`)).status, 405);
});

test('tasks: create, plain due dates, done, filters, sort, trash and restore', async () => {
  const { call } = setup();
  assert.equal((await call('POST', '/tasks', {})).status, 400);
  assert.equal((await call('POST', '/tasks', { title: '  ' })).status, 400);
  assert.equal((await call('POST', '/tasks', { title: 'x', due_date: '2026-02-30' })).status, 400);
  assert.equal((await call('POST', '/tasks', { title: 'x', due_date: '2026-03-27T10:00:00Z' })).status, 400);
  assert.equal((await call('POST', '/tasks', { title: 'x', project_id: crypto.randomUUID() })).status, 400);
  assert.equal((await call('POST', '/tasks', { title: 'x', when: 'now' })).status, 400);

  // the day Israel moves to summer time stays the same date
  const dst = await call('POST', '/tasks', { title: 'Clocks change', due_date: '2026-03-27' });
  assert.equal(dst.body.due_date, '2026-03-27');
  const late = await call('POST', '/tasks', { title: 'Call the plumber', due_date: '2026-12-21' });
  const nodate = await call('POST', '/tasks', { title: 'Herb box ideas', due_date: '' });
  assert.equal(nodate.body.due_date, null);
  const today = await call('POST', '/tasks', { title: 'להזמין כרטיסים', details: 'לטיול', due_date: '2026-12-23' });

  const open = await call('GET', '/tasks');
  assert.deepEqual(open.body.tasks.map((t: { title: string }) => t.title),
    ['Clocks change', 'Call the plumber', 'להזמין כרטיסים', 'Herb box ideas']);
  const dueNow = await call('GET', '/tasks?due_to=2026-12-23&due_from=2026-12-01');
  assert.equal(dueNow.body.count, 2);
  assert.equal((await call('GET', '/tasks?q=טיול')).body.count, 1);
  assert.equal((await call('GET', '/tasks?project_id=none')).body.count, 4);
  assert.equal((await call('GET', '/tasks?due_to=tomorrow')).status, 400);

  const done = await call('PATCH', `/tasks/${late.body.id}`, { done: true });
  assert.equal(done.body.done, true);
  const doneAt = done.body.done_at;
  // done again keeps the first done time
  assert.equal((await call('PATCH', `/tasks/${late.body.id}`, { done: true })).body.done_at, doneAt);
  assert.equal((await call('GET', '/tasks')).body.count, 3);
  assert.equal((await call('GET', '/tasks?status=done')).body.count, 1);
  assert.equal((await call('GET', '/tasks?status=all')).body.tasks.at(-1).id, late.body.id); // done last
  assert.equal((await call('PATCH', `/tasks/${late.body.id}`, { done: false })).body.done_at, null);

  assert.equal((await call('DELETE', `/tasks/${today.body.id}`)).body.in_trash, true);
  assert.equal((await call('GET', '/tasks')).body.count, 3);
  assert.equal((await call('GET', '/tasks?trash=true')).body.count, 1);
  assert.equal((await call('GET', '/tasks?include_deleted=true&limit=5000')).body.count, 4); // backup sees everything
  assert.equal((await call('POST', `/tasks/${today.body.id}/restore`)).body.in_trash, false);
  assert.equal((await call('GET', '/tasks/not-a-uuid')).status, 400);
  assert.equal((await call('GET', `/tasks/${crypto.randomUUID()}`)).status, 404);
  assert.equal((await call('GET', '/tasks', undefined, null)).status, 401);
  assert.equal((await call('GET', '/projects', undefined, null)).status, 401);
});

test('notes: optional project_id and filter; old requests behave as before', async () => {
  const { call } = setup();
  const p = await call('POST', '/projects', { name: 'Trip' });
  const a = await call('POST', '/notes', { title: 'Packing', project_id: p.body.id });
  const b = await call('POST', '/notes', { title: 'Plain' });
  assert.equal(b.body.project_id, null);
  assert.equal((await call('GET', `/notes?project_id=${p.body.id}`)).body.count, 1);
  assert.equal((await call('GET', '/notes?project_id=none')).body.notes[0].id, b.body.id);
  assert.equal((await call('GET', '/notes')).body.count, 2);
  assert.equal((await call('PATCH', `/notes/${a.body.id}`, { project_id: '' })).body.project_id, null);
  assert.equal((await call('PATCH', `/notes/${a.body.id}`, { project_id: crypto.randomUUID() })).status, 400);
});

test('MCP: task and project tools', async () => {
  const { call } = setup();
  let id = 100;
  const tool = async (name: string, args: Record<string, unknown>) =>
    (await call('POST', '/mcp', { jsonrpc: '2.0', id: id++, method: 'tools/call', params: { name, arguments: args } })).body.result;
  const proj = await tool('create_project', { name: 'Home' });
  assert.equal(proj.isError, false);
  const t = await tool('create_task', { title: 'Fix the gate', due_date: '2026-12-24', project_id: proj.structuredContent.id });
  assert.equal(t.structuredContent.due_date, '2026-12-24');
  const listed = await tool('list_tasks', { due_to: '2026-12-31', limit: 1000 });
  assert.equal(listed.structuredContent.count, 1);
  assert.equal((await tool('update_task', { id: t.structuredContent.id, done: true })).structuredContent.done, true);
  assert.equal((await tool('list_tasks', {})).structuredContent.count, 0);
  assert.equal((await tool('delete_task', { id: t.structuredContent.id })).structuredContent.in_trash, true);
  assert.equal((await tool('restore_task', { id: t.structuredContent.id })).structuredContent.in_trash, false);
  assert.equal((await tool('get_task', { id: t.structuredContent.id })).structuredContent.title, 'Fix the gate');
  assert.equal((await tool('update_project', { id: proj.structuredContent.id, archived: true })).structuredContent.archived, true);
  assert.equal((await tool('list_projects', {})).structuredContent.count, 0);
  assert.equal((await tool('list_projects', { include_archived: true })).structuredContent.count, 1);
  assert.equal((await tool('create_task', { title: '' })).isError, true);
  assert.equal((await tool('delete_project', { id: proj.structuredContent.id })).structuredContent.in_trash, true);
  assert.equal((await tool('list_projects', { include_archived: true })).structuredContent.count, 0);
  assert.equal((await tool('restore_project', { id: proj.structuredContent.id })).structuredContent.in_trash, false);
  // like list_notes, include_deleted is ignored by the tool (only the backup uses it, over REST)
  await tool('delete_task', { id: t.structuredContent.id });
  assert.equal((await tool('list_tasks', { include_deleted: true, status: 'all' })).structuredContent.count, 0);
});

test('OpenAPI lists the new operations and keeps descriptions under 300 characters', async () => {
  const { call } = setup();
  const spec = (await call('GET', '/openapi.json', undefined, null)).body;
  const ops: string[] = [];
  for (const item of Object.values(spec.paths) as Record<string, { operationId: string; description: string }>[]) {
    for (const op of Object.values(item)) {
      ops.push(op.operationId);
      assert.ok(op.description.length <= 300, op.operationId);
    }
  }
  for (const name of ['listNotes', 'createNote', 'getNote', 'updateNote', 'deleteNote', 'restoreNote',
    'listTasks', 'createTask', 'getTask', 'updateTask', 'deleteTask', 'restoreTask',
    'listProjects', 'createProject', 'getProject', 'updateProject', 'deleteProject', 'restoreProject']) assert.ok(ops.includes(name), name);
});

test('tasks: remind_at needs a time with an offset, is stored in UTC, and can be cleared', async () => {
  const { call } = setup();
  for (const bad of ['2026-12-24', '2026-12-24T09:00', '2026-02-30T09:00:00+02:00', '2026-12-24T25:00:00Z', 'tomorrow', 5]) {
    const r = await call('POST', '/tasks', { title: 'x', remind_at: bad });
    assert.equal(r.status, 400, String(bad));
  }
  // 09:00 Israel on the day summer time starts (+03:00 from 02:00 that night) is 06:00 UTC
  const t = await call('POST', '/tasks', { title: 'Call mum', remind_at: '2026-03-27T09:00:00+03:00' });
  assert.equal(t.status, 201);
  assert.equal(t.body.remind_at, '2026-03-27T06:00:00.000Z');
  // the day before, still winter time (+02:00)
  const w = await call('PATCH', `/tasks/${t.body.id}`, { remind_at: '2026-03-26T09:00:00+02:00' });
  assert.equal(w.body.remind_at, '2026-03-26T07:00:00.000Z');
  assert.equal((await call('PATCH', `/tasks/${t.body.id}`, { remind_at: '' })).body.remind_at, null);
  assert.equal(parseDateTime('2026-12-24T09:00:00.5Z', 'x'), '2026-12-24T09:00:00.500Z');
});

test('MCP: create_task and update_task take remind_at; no type arrays for Gemini', async () => {
  const { call } = setup();
  const tools = (await call('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).body.result.tools;
  for (const name of ['create_task', 'update_task']) {
    const tool = tools.find((x: { name: string }) => x.name === name);
    assert.equal(tool.inputSchema.properties.remind_at.type, 'string', name);
  }
  const r = await call('POST', '/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'create_task', arguments: { title: 'Pay rent', remind_at: '2026-12-24T09:00:00+02:00' } } });
  assert.equal(r.body.result.structuredContent.remind_at, '2026-12-24T07:00:00.000Z');
});
