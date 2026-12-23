// Runs the notes API locally with an in-memory store (no Supabase needed), for testing:
//   node scripts/local-api.ts            -> http://localhost:8787/functions/v1/notes-api
// The key is a throwaway test value, not your real NOTES_API_KEY.
import { createServer } from 'node:http';
import { createHandler } from '../supabase/functions/notes-api/handler.ts';
import { memoryProjectsStore, memoryStore, memoryTasksStore } from '../supabase/functions/notes-api/memory-store.ts';

const port = Number(process.env.PORT) || 8787;
const apiKey = process.env.LOCAL_API_KEY || 'local-test-key';
const base = `http://localhost:${port}/functions/v1/notes-api`;
const handle = createHandler({ store: memoryStore(), tasks: memoryTasksStore(), projects: memoryProjectsStore(), apiKey, publicBaseUrl: base });

createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const body = chunks.length ? Buffer.concat(chunks) : undefined;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
  const response = await handle(
    new Request(`http://localhost:${port}${req.url}`, {
      method: req.method,
      headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
    }),
  );
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
}).listen(port, () => console.log(`Local notes API: ${base}  (key: ${apiKey})`));
