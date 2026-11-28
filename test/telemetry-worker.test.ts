import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import worker, { type TelemetryDatabase } from '../telemetry-worker/src/index.ts';

const INSTALL_ID = '11111111-1111-4111-8111-111111111111';

function payload(extra: Record<string, unknown> = {}) {
  return {
    installId: INSTALL_ID,
    version: '1.2.3',
    os: 'linux',
    arch: 'x64',
    nodeVersion: 22,
    day: '2026-11-28',
    tools: { get_today_status: 2, punch: 1 },
    prompts: { end_of_day: 1 },
    resources: { today: 3, 'close-out-month': 1 },
    ...extra,
  };
}

class FakeStatement {
  constructor(
    readonly sql: string,
    readonly values: unknown[] = [],
  ) {}

  bind(...values: Array<string | number>): FakeStatement {
    return new FakeStatement(this.sql, values);
  }
}

function fakeDb() {
  const batches: FakeStatement[][] = [];
  const db: TelemetryDatabase = {
    prepare(sql: string) {
      return new FakeStatement(sql);
    },
    async batch(statements) {
      batches.push(statements as FakeStatement[]);
    },
  };
  return { db, batches };
}

function post(body: unknown, headers: Record<string, string> = {}) {
  return new Request('https://telemetry.example.test/v1/ingest', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('telemetry worker', () => {
  it('決めた形だけを受け、日と回数を upsert する', async () => {
    const { db, batches } = fakeDb();
    const response = await worker.fetch(
      post(payload(), { 'x-forwarded-for': '203.0.113.9', 'cf-connecting-ip': '203.0.113.8' }),
      { DB: db },
    );
    expect(response.status).toBe(204);
    expect(await response.text()).toBe('');
    expect(batches).toHaveLength(1);
    const statements = batches[0] ?? [];
    const serialized = JSON.stringify(statements);
    expect(serialized).not.toContain('203.0.113.9');
    expect(serialized).not.toContain('203.0.113.8');
    expect(serialized).not.toContain('x-forwarded-for');
    const install = statements[0];
    expect(install?.sql).toContain('INSERT INTO daily_installs');
    expect(install?.sql).not.toContain(INSTALL_ID);
    expect(install?.values).toEqual([INSTALL_ID, '2026-11-28', '1.2.3', 'linux', 'x64', 22]);
    expect(statements[1]?.sql).toContain('DELETE FROM daily_counts');
    const counts = statements.slice(2).map((statement) => statement.values);
    expect(counts).toEqual([
      [INSTALL_ID, '2026-11-28', 'tool', 'get_today_status', 2],
      [INSTALL_ID, '2026-11-28', 'tool', 'punch', 1],
      [INSTALL_ID, '2026-11-28', 'prompt', 'end_of_day', 1],
      [INSTALL_ID, '2026-11-28', 'resource', 'today', 3],
      [INSTALL_ID, '2026-11-28', 'resource', 'close-out-month', 1],
    ]);

    const empty = await worker.fetch(
      post({ ...payload(), tools: {}, prompts: {}, resources: {} }),
      { DB: db },
    );
    expect(empty.status).toBe(204);
    expect(batches[1]?.map((statement) => statement.sql).join('\n')).not.toContain(
      'INSERT INTO daily_counts',
    );
  });

  it('未知の項目、長すぎる本体、名前の形が違うものは保存しない', async () => {
    const cases: unknown[] = [
      payload({ token: 'super-secret-token' }),
      payload({ companyId: 'company-9988' }),
      payload({ tools: { '/home/alice/secrets': 1 } }),
      payload({ tools: { 'Staff Name': 1 } }),
      payload({ os: 'linux;drop' }),
      payload({ day: '2026-11-31' }),
      payload({ nodeVersion: '22' }),
      payload({ extra: true }),
      { ...payload(), tools: { punch: 1 }, hostname: 'laptop.internal' },
    ];
    for (const body of cases) {
      const { db, batches } = fakeDb();
      const response = await worker.fetch(post(body), { DB: db });
      const text = await response.text();
      expect(response.status).toBe(400);
      expect(text).toBe('invalid payload');
      expect(text).not.toContain('super-secret-token');
      expect(batches).toEqual([]);
    }

    const { db, batches } = fakeDb();
    const huge = await worker.fetch(post('x'.repeat(9000)), { DB: db });
    expect(huge.status).toBe(413);
    expect(batches).toEqual([]);
  });

  it('POST /v1/ingest 以外は保存しない。データベースの失敗は中身を返さない', async () => {
    const { db } = fakeDb();
    expect(
      (await worker.fetch(new Request('https://telemetry.example.test/v1/ingest'), { DB: db }))
        .status,
    ).toBe(405);
    expect(
      (
        await worker.fetch(
          new Request('https://telemetry.example.test/', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          }),
          { DB: db },
        )
      ).status,
    ).toBe(404);

    const failing: TelemetryDatabase = {
      prepare(sql: string) {
        return new FakeStatement(sql);
      },
      async batch() {
        throw new Error('d1 exploded with 203.0.113.9');
      },
    };
    const response = await worker.fetch(post(payload()), { DB: failing });
    const text = await response.text();
    expect(response.status).toBe(500);
    expect(text).toBe('unavailable');
    expect(text).not.toContain('203.0.113.9');
  });
});

describe('telemetry worker files', () => {
  it('schema と wrangler のひな形があり、npm の公開対象に入らない', () => {
    const schema = readFileSync('telemetry-worker/schema.sql', 'utf8');
    expect(schema).toContain('CREATE TABLE IF NOT EXISTS daily_installs');
    expect(schema).toContain('PRIMARY KEY (install_id, day)');
    expect(schema).toContain('CREATE TABLE IF NOT EXISTS daily_counts');
    const wrangler = readFileSync('telemetry-worker/wrangler.toml', 'utf8');
    expect(wrangler).toContain('database_id = "00000000-0000-0000-0000-000000000000"');
    expect(wrangler).toContain('binding = "DB"');
    const readme = readFileSync('telemetry-worker/README.md', 'utf8');
    expect(readme).toContain('wrangler deploy');
    expect(readme).toMatch(/daily active|日次/i);
    const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { files: string[] };
    expect(pkg.files).toEqual(['dist']);
    expect(pkg.files).not.toContain('telemetry-worker');
  });
});
