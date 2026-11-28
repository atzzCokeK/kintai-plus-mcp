import { parseTelemetryPayload, type TelemetryPayload } from './validate.ts';

const MAX_BODY = 8192;
const PATH = '/v1/ingest';

export interface TelemetryStatement {
  bind(...values: Array<string | number>): TelemetryStatement;
}

/** wrangler.toml の D1 バインディング `DB`。IP やヘッダは渡さない。 */
export interface TelemetryDatabase {
  prepare(query: string): TelemetryStatement;
  batch(statements: readonly TelemetryStatement[]): Promise<unknown>;
}

interface Env {
  DB: TelemetryDatabase;
}

const worker = {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handleTelemetryRequest(request, env.DB);
  },
};

export default worker;

export async function handleTelemetryRequest(
  request: Request,
  db: TelemetryDatabase,
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== PATH) return text('not found', 404);
  if (request.method !== 'POST') return text('method not allowed', 405);
  const type = request.headers.get('content-type') ?? '';
  if (!type.toLowerCase().includes('application/json')) return text('invalid payload', 400);
  const body = await readLimited(request);
  if (body === undefined) return text('payload too large', 413);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return text('invalid payload', 400);
  }
  const payload = parseTelemetryPayload(parsed);
  if (!payload) return text('invalid payload', 400);
  try {
    await store(db, payload);
  } catch {
    return text('unavailable', 500);
  }
  return new Response(null, { status: 204 });
}

async function store(db: TelemetryDatabase, payload: TelemetryPayload): Promise<void> {
  const statements: TelemetryStatement[] = [
    db
      .prepare(
        `INSERT INTO daily_installs (install_id, day, version, os, arch, node_version)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (install_id, day) DO UPDATE SET
           version = excluded.version,
           os = excluded.os,
           arch = excluded.arch,
           node_version = excluded.node_version`,
      )
      .bind(
        payload.installId,
        payload.day,
        payload.version,
        payload.os,
        payload.arch,
        payload.nodeVersion,
      ),
    db
      .prepare('DELETE FROM daily_counts WHERE install_id = ? AND day = ?')
      .bind(payload.installId, payload.day),
  ];
  const groups = [
    ['tool', payload.tools],
    ['prompt', payload.prompts],
    ['resource', payload.resources],
  ] as const;
  for (const [kind, counts] of groups) {
    for (const [name, count] of Object.entries(counts)) {
      statements.push(
        db
          .prepare(
            'INSERT INTO daily_counts (install_id, day, kind, name, count) VALUES (?, ?, ?, ?, ?)',
          )
          .bind(payload.installId, payload.day, kind, name, count),
      );
    }
  }
  await db.batch(statements);
}

async function readLimited(request: Request): Promise<Uint8Array | undefined> {
  const declared = request.headers.get('content-length');
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_BODY))
    return undefined;
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > MAX_BODY) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function text(body: string, status: number): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
}
