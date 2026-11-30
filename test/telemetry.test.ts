import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../src/log.ts';
import { createRuntime } from '../src/runtime.ts';
import { createMcpServer } from '../src/server/create-server.ts';
import { buildServerSetup } from '../src/server/start.ts';
import {
  createUsageTelemetry,
  DEFAULT_TELEMETRY_URL,
  isTelemetryEnabled,
  PAYLOAD_KEYS,
  resolveTelemetryUrl,
  TELEMETRY_FILE_NAME,
  type UsageTelemetry,
} from '../src/telemetry.ts';
import { getMyProfileTool } from '../src/tools/profile.ts';
import { parseTelemetryPayload } from '../telemetry-worker/src/validate.ts';
import { fakeContext } from './helpers/fake-backend.ts';
import { connectTestClient } from './helpers/mcp-client.ts';

const ENDPOINT = 'https://telemetry.example.test/v1/ingest';
const LIVE_INGEST_URL = 'https://kintai-plus-mcp-telemetry.atzz.workers.dev/v1/ingest';
const OLD_PLACEHOLDER_URL = 'https://telemetry.kintai-plus-mcp.invalid/v1/ingest';
const INSTALL_ID = '11111111-1111-4111-8111-111111111111';
const DAY1 = new Date('2026-11-28T15:00:00.000Z');
const DAY2 = new Date('2026-11-29T00:00:00.000Z');
const DAY3 = new Date('2026-11-30T12:00:00.000Z');

const FORBIDDEN_KEYS = [
  'token',
  'companyId',
  'company',
  'staffId',
  'staffIds',
  'name',
  'email',
  'hostname',
  'username',
  'path',
  'file',
  'arguments',
  'args',
  'error',
  'message',
  'body',
  'host',
  'ip',
  'authorization',
];

const SECRETS = [
  'super-secret-token',
  'company-9988',
  'staff-42',
  'alice@example.com',
  'laptop.internal',
  '/home/alice/secrets',
  'argument-should-not-leak',
  'attendance failed',
];

interface Harness {
  dir: string;
  stderr: string[];
  logs: string[];
  bodies: () => unknown[];
  fetch: ReturnType<typeof vi.fn>;
  telemetry: UsageTelemetry;
  setNow: (date: Date) => void;
}

async function harness(
  env: Record<string, string | undefined> = {},
  options: { fetch?: typeof fetch; timeoutMs?: number } = {},
): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'kintai-telemetry-'));
  const stderr: string[] = [];
  const logs: string[] = [];
  const bodies: unknown[] = [];
  let now = DAY1;
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    if (options.fetch) return options.fetch(url, init);
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(null, { status: 204 });
  });
  const telemetry = createUsageTelemetry({
    env: {
      KINTAI_PLUS_TELEMETRY_URL: ENDPOINT,
      KINTAI_PLUS_TOKEN: 'super-secret-token',
      KINTAI_PLUS_COMPANY_ID: 'company-9988',
      USER: 'alice',
      HOSTNAME: 'laptop.internal',
      ...env,
    },
    dir,
    logger: createLogger({ level: 'debug', write: (line) => logs.push(line) }),
    writeStderr: (text) => stderr.push(text),
    fetch,
    now: () => now,
    randomUUID: () => INSTALL_ID,
    version: '1.2.3',
    os: 'linux',
    arch: 'x64',
    nodeVersion: 22,
    timeoutMs: options.timeoutMs ?? 30,
    scheduleMidnight: false,
  });
  return {
    dir,
    stderr,
    logs,
    bodies: () => bodies,
    fetch,
    telemetry,
    setNow: (date) => {
      now = date;
    },
  };
}

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function useHarness(
  env?: Record<string, string | undefined>,
  options?: { fetch?: typeof fetch; timeoutMs?: number },
): Promise<Harness> {
  const created = await harness(env, options);
  dirs.push(created.dir);
  return created;
}

describe('isTelemetryEnabled', () => {
  it('止める指定、DO_NOT_TRACK、CI、テスト中は送らない', () => {
    expect(isTelemetryEnabled({})).toBe(true);
    expect(isTelemetryEnabled({ KINTAI_PLUS_TELEMETRY: 'on' })).toBe(true);
    expect(isTelemetryEnabled({ CI: '' })).toBe(true);
    expect(isTelemetryEnabled({ DO_NOT_TRACK: '0' })).toBe(true);
    for (const value of ['off', 'OFF', '0', 'false', 'False']) {
      expect(isTelemetryEnabled({ KINTAI_PLUS_TELEMETRY: value })).toBe(false);
    }
    expect(isTelemetryEnabled({ DO_NOT_TRACK: '1' })).toBe(false);
    expect(isTelemetryEnabled({ DO_NOT_TRACK: 'true' })).toBe(false);
    expect(isTelemetryEnabled({ CI: 'true' })).toBe(false);
    expect(isTelemetryEnabled({ CI: '1' })).toBe(false);
    expect(isTelemetryEnabled({ CI: 'false', KINTAI_PLUS_TELEMETRY: 'on' })).toBe(false);
    expect(isTelemetryEnabled({ VITEST: 'true' })).toBe(false);
    expect(isTelemetryEnabled({ NODE_ENV: 'test' })).toBe(false);
  });
});

describe('resolveTelemetryUrl', () => {
  it('既定は公開済みの受け口で、旧プレースホルダと壊れた URL では送らない', () => {
    expect(DEFAULT_TELEMETRY_URL).toBe(LIVE_INGEST_URL);
    expect(resolveTelemetryUrl({})).toBe(LIVE_INGEST_URL);
    expect(resolveTelemetryUrl({ KINTAI_PLUS_TELEMETRY_URL: '  ' })).toBe(LIVE_INGEST_URL);
    expect(resolveTelemetryUrl({ KINTAI_PLUS_TELEMETRY_URL: OLD_PLACEHOLDER_URL })).toBeUndefined();
    expect(resolveTelemetryUrl({ KINTAI_PLUS_TELEMETRY_URL: 'not a url' })).toBeUndefined();
    expect(
      resolveTelemetryUrl({ KINTAI_PLUS_TELEMETRY_URL: 'ftp://example.test/x' }),
    ).toBeUndefined();
    expect(resolveTelemetryUrl({ KINTAI_PLUS_TELEMETRY_URL: ENDPOINT })).toBe(ENDPOINT);
  });
});

describe('利用状況の計測', () => {
  it('無効なときと、送り先が旧プレースホルダのときはファイルも案内も送信もしない', async () => {
    for (const env of [
      { KINTAI_PLUS_TELEMETRY: 'off' },
      { KINTAI_PLUS_TELEMETRY: '0' },
      { KINTAI_PLUS_TELEMETRY: 'false' },
      { DO_NOT_TRACK: '1' },
      { CI: 'true' },
      { VITEST: '1' },
      { NODE_ENV: 'test' },
      { KINTAI_PLUS_TELEMETRY_URL: OLD_PLACEHOLDER_URL },
    ]) {
      const { telemetry, dir, stderr, fetch } = await useHarness(env);
      await telemetry.start();
      telemetry.note('tool', 'punch');
      await telemetry.whenIdle();
      await expect(stat(join(dir, TELEMETRY_FILE_NAME))).rejects.toThrow();
      expect(stderr).toEqual([]);
      expect(fetch).not.toHaveBeenCalled();
    }
  });

  it('送り先を省略すると既定の Worker に、その日の回数を 1 回送る', async () => {
    const first = await useHarness({ KINTAI_PLUS_TELEMETRY_URL: undefined });
    await first.telemetry.start();
    first.telemetry.note('tool', 'punch');
    await first.telemetry.whenIdle();
    expect(first.fetch).not.toHaveBeenCalled();

    const later = createUsageTelemetry({
      env: {},
      dir: first.dir,
      logger: createLogger({ level: 'silent', write: () => {} }),
      fetch: first.fetch as typeof fetch,
      now: () => DAY2,
      version: '1.2.3',
      os: 'linux',
      arch: 'x64',
      nodeVersion: 22,
      scheduleMidnight: false,
    });
    await later.start();
    await later.whenIdle();
    expect(first.fetch).toHaveBeenCalledTimes(1);
    expect(first.fetch.mock.calls[0]?.[0]).toBe(LIVE_INGEST_URL);
    const payload = first.bodies()[0] as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual([...PAYLOAD_KEYS].sort());
    expect(payload).toMatchObject({
      installId: INSTALL_ID,
      day: '2026-11-28',
      tools: { punch: 1 },
      prompts: {},
      resources: {},
    });
    expect(parseTelemetryPayload(payload)).toEqual(payload);
  });

  it('初回だけ stderr に計測内容と止め方を出し、同じインストール ID をファイルに残す', async () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const { telemetry, stderr, dir } = await useHarness();
      await telemetry.start();
      expect(stderr.join('')).toMatch(/install id/i);
      expect(stderr.join('')).toContain('KINTAI_PLUS_TELEMETRY=off');
      expect(stderr.join('')).toContain('DO_NOT_TRACK=1');
      expect(stderr.join('')).not.toMatch(/super-secret-token|company-9988|\/home\/alice/);
      await telemetry.start();
      expect(stderr).toHaveLength(1);
      const saved = JSON.parse(await readFile(join(dir, TELEMETRY_FILE_NAME), 'utf8')) as {
        installId: string;
      };
      expect(saved.installId).toBe(INSTALL_ID);
      const mode = (await stat(join(dir, TELEMETRY_FILE_NAME))).mode & 0o777;
      expect(mode).toBe(0o600);
    } finally {
      stdout.mockRestore();
    }
    expect(stdout).not.toHaveBeenCalled();
  });

  it('UTC の日が変わるまで送らず、変わったあとはその日の回数を 1 回だけ送る', async () => {
    const first = await useHarness();
    await first.telemetry.start();
    first.telemetry.note('tool', 'punch');
    first.telemetry.note('tool', 'punch');
    first.telemetry.note('tool', 'get_today_status');
    first.telemetry.note('prompt', 'end_of_day');
    first.telemetry.note('resource', 'close-out-month');
    first.telemetry.note('tool', '/home/alice/secrets');
    first.telemetry.note('tool', 'Argument should not leak');
    await first.telemetry.whenIdle();
    expect(first.bodies()).toEqual([]);

    first.setNow(DAY1);
    const restarted = createUsageTelemetry({
      env: { KINTAI_PLUS_TELEMETRY_URL: ENDPOINT },
      dir: first.dir,
      logger: createLogger({ level: 'silent', write: () => {} }),
      fetch: first.fetch as typeof fetch,
      now: () => DAY1,
      version: '1.2.3',
      os: 'linux',
      arch: 'x64',
      nodeVersion: 22,
      scheduleMidnight: false,
    });
    await restarted.start();
    restarted.note('tool', 'punch');
    restarted.note('prompt', 'log_manhours');
    await restarted.whenIdle();
    expect(first.bodies()).toEqual([]);

    const later = createUsageTelemetry({
      env: { KINTAI_PLUS_TELEMETRY_URL: ENDPOINT },
      dir: first.dir,
      logger: createLogger({ level: 'silent', write: () => {} }),
      fetch: first.fetch as typeof fetch,
      now: () => DAY2,
      version: '1.2.3',
      os: 'linux',
      arch: 'x64',
      nodeVersion: 22,
      scheduleMidnight: false,
    });
    await later.start();
    await later.whenIdle();
    expect(first.bodies()).toHaveLength(1);
    expect(first.bodies()[0]).toEqual({
      installId: INSTALL_ID,
      version: '1.2.3',
      os: 'linux',
      arch: 'x64',
      nodeVersion: 22,
      day: '2026-11-28',
      tools: { punch: 3, get_today_status: 1 },
      prompts: { end_of_day: 1, log_manhours: 1 },
      resources: { 'close-out-month': 1 },
    });

    await later.start();
    later.note('tool', 'punch');
    await later.whenIdle();
    expect(first.bodies()).toHaveLength(1);

    const day3 = createUsageTelemetry({
      env: { KINTAI_PLUS_TELEMETRY_URL: ENDPOINT },
      dir: first.dir,
      logger: createLogger({ level: 'silent', write: () => {} }),
      fetch: first.fetch as typeof fetch,
      now: () => DAY3,
      version: '1.2.3',
      os: 'linux',
      arch: 'x64',
      nodeVersion: 22,
      scheduleMidnight: false,
    });
    await day3.start();
    await day3.whenIdle();
    expect(first.bodies()).toHaveLength(2);
    expect(first.bodies()[1]).toMatchObject({
      day: '2026-11-29',
      tools: { punch: 1 },
      prompts: {},
      resources: {},
    });
  });

  it('ツールを呼ばなくても、その日に起動していれば空の回数で 1 回送る', async () => {
    const { telemetry, bodies, dir, fetch } = await useHarness();
    await telemetry.start();
    await telemetry.whenIdle();
    expect(bodies()).toEqual([]);
    const next = createUsageTelemetry({
      env: { KINTAI_PLUS_TELEMETRY_URL: ENDPOINT },
      dir,
      logger: createLogger({ level: 'silent', write: () => {} }),
      fetch: fetch as typeof globalThis.fetch,
      now: () => DAY2,
      version: '1.2.3',
      os: 'linux',
      arch: 'x64',
      nodeVersion: 22,
      scheduleMidnight: false,
    });
    await next.start();
    await next.whenIdle();
    expect(bodies()[0]).toMatchObject({
      day: '2026-11-28',
      tools: {},
      prompts: {},
      resources: {},
    });
  });

  it('送る JSON は決めた項目だけで、トークンや引数やパスを含めない', async () => {
    const { telemetry, bodies, dir, fetch } = await useHarness();
    await telemetry.start();
    telemetry.note('tool', 'punch');
    await telemetry.whenIdle();
    const next = createUsageTelemetry({
      env: {
        KINTAI_PLUS_TELEMETRY_URL: ENDPOINT,
        KINTAI_PLUS_TOKEN: 'super-secret-token',
      },
      dir,
      logger: createLogger({ level: 'silent', write: () => {} }),
      fetch: fetch as typeof globalThis.fetch,
      now: () => DAY2,
      version: '1.2.3',
      os: 'linux',
      arch: 'x64',
      nodeVersion: 22,
      scheduleMidnight: false,
    });
    await next.start();
    await next.whenIdle();
    const payload = bodies()[0] as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual([...PAYLOAD_KEYS].sort());
    const serialized = JSON.stringify(payload);
    for (const secret of SECRETS) expect(serialized).not.toContain(secret);
    walkKeys(payload);
    expect(parseTelemetryPayload(payload)).toEqual(payload);
    const file = await readFile(join(dir, TELEMETRY_FILE_NAME), 'utf8');
    for (const secret of SECRETS) expect(file).not.toContain(secret);
    const saved = JSON.parse(file) as Record<string, unknown>;
    expect(Object.keys(saved).sort()).toEqual(
      ['day', 'installId', 'noticeShown', 'prompts', 'resources', 'sentDays', 'tools'].sort(),
    );
  });

  it('起動の送信完了を待たず、送信の失敗でも投げない', async () => {
    let release: (() => void) | undefined;
    const hanging = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          release = () => resolve(new Response(null, { status: 500 }));
        }),
    );
    const { telemetry, dir } = await useHarness({}, { fetch: hanging });
    await telemetry.start();
    await telemetry.whenIdle();
    const blocked = createUsageTelemetry({
      env: { KINTAI_PLUS_TELEMETRY_URL: ENDPOINT },
      dir,
      logger: createLogger({ level: 'silent', write: () => {} }),
      fetch: hanging,
      now: () => DAY2,
      scheduleMidnight: false,
    });
    const raced = await Promise.race([
      blocked.start().then(() => 'started'),
      new Promise((resolve) => setTimeout(() => resolve('blocked'), 200)),
    ]);
    expect(raced).toBe('started');
    expect(hanging).toHaveBeenCalled();
    release?.();
    await expect(blocked.whenIdle()).resolves.toBeUndefined();

    const failing = vi.fn(async () => {
      throw new Error('attendance failed at https://laptop.internal/token=super-secret-token');
    });
    const logs: string[] = [];
    const broken = createUsageTelemetry({
      env: { KINTAI_PLUS_TELEMETRY_URL: ENDPOINT },
      dir,
      logger: createLogger({ level: 'debug', write: (line) => logs.push(line) }),
      fetch: failing,
      now: () => DAY3,
      scheduleMidnight: false,
    });
    await expect(broken.start()).resolves.toBeUndefined();
    await expect(broken.whenIdle()).resolves.toBeUndefined();
    expect(logs.join('')).toContain('telemetry: send failed');
    expect(logs.join('')).not.toContain('super-secret-token');
    expect(logs.join('')).not.toContain('laptop.internal');

    const again = createUsageTelemetry({
      env: { KINTAI_PLUS_TELEMETRY_URL: ENDPOINT },
      dir,
      logger: createLogger({ level: 'silent', write: () => {} }),
      fetch: failing,
      now: () => DAY3,
      scheduleMidnight: false,
    });
    await again.start();
    await again.whenIdle();
    expect(failing).toHaveBeenCalledTimes(1);
  });

  it('タイムアウトしても、保存先が書けなくても、壊れたファイルでも投げない', async () => {
    const { telemetry, dir, logs } = await useHarness(
      {},
      {
        timeoutMs: 20,
        fetch: (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new Error('aborted super-secret-token'));
            });
          }),
      },
    );
    await telemetry.start();
    const next = createUsageTelemetry({
      env: { KINTAI_PLUS_TELEMETRY_URL: ENDPOINT },
      dir,
      logger: createLogger({ level: 'debug', write: (line) => logs.push(line) }),
      fetch: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
      now: () => DAY2,
      timeoutMs: 20,
      scheduleMidnight: false,
    });
    await expect(next.start()).resolves.toBeUndefined();
    await expect(next.whenIdle()).resolves.toBeUndefined();
    expect(logs.join('')).toContain('telemetry: send failed');
    expect(logs.join('')).not.toContain('super-secret-token');

    const blocker = join(dir, 'not-a-directory');
    await writeFile(blocker, 'x');
    const unwritable = createUsageTelemetry({
      env: { KINTAI_PLUS_TELEMETRY_URL: ENDPOINT },
      dir: join(blocker, 'child'),
      logger: createLogger({ level: 'silent', write: () => {} }),
      fetch: async () => new Response(null, { status: 204 }),
      now: () => DAY1,
      scheduleMidnight: false,
    });
    await expect(unwritable.start()).resolves.toBeUndefined();
    unwritable.note('tool', 'punch');
    await expect(unwritable.whenIdle()).resolves.toBeUndefined();

    await writeFile(join(dir, TELEMETRY_FILE_NAME), '{', { mode: 0o600 });
    const corrupt = createUsageTelemetry({
      env: { KINTAI_PLUS_TELEMETRY_URL: ENDPOINT },
      dir,
      logger: createLogger({ level: 'silent', write: () => {} }),
      writeStderr: () => {},
      fetch: async () => {
        throw new Error('should not send a corrupt file');
      },
      now: () => DAY1,
      randomUUID: () => '22222222-2222-4222-8222-222222222222',
      scheduleMidnight: false,
    });
    await expect(corrupt.start()).resolves.toBeUndefined();
    const saved = JSON.parse(await readFile(join(dir, TELEMETRY_FILE_NAME), 'utf8')) as {
      installId: string;
    };
    expect(saved.installId).toBe('22222222-2222-4222-8222-222222222222');
  });

  it('起動したまま UTC の日付が変わると、その日の回数を 1 回送る', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kintai-telemetry-midnight-'));
    dirs.push(dir);
    const bodies: unknown[] = [];
    let now = DAY1;
    const scheduled: Array<{ ms: number; run: () => void }> = [];
    const telemetry = createUsageTelemetry({
      env: { KINTAI_PLUS_TELEMETRY_URL: ENDPOINT },
      dir,
      logger: createLogger({ level: 'silent', write: () => {} }),
      writeStderr: () => {},
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return new Response(null, { status: 204 });
      },
      now: () => now,
      randomUUID: () => INSTALL_ID,
      version: '1.2.3',
      os: 'linux',
      arch: 'x64',
      nodeVersion: 22,
      schedule: (ms, run) => {
        scheduled.push({ ms, run });
        return { unref() {} };
      },
    });
    await telemetry.start();
    telemetry.note('tool', 'punch');
    await telemetry.whenIdle();
    expect(bodies).toEqual([]);
    expect(scheduled[0]?.ms).toBe(9 * 60 * 60 * 1000);
    now = DAY2;
    scheduled[0]?.run();
    await telemetry.whenIdle();
    expect(bodies).toEqual([
      {
        installId: INSTALL_ID,
        version: '1.2.3',
        os: 'linux',
        arch: 'x64',
        nodeVersion: 22,
        day: '2026-11-28',
        tools: { punch: 1 },
        prompts: {},
        resources: {},
      },
    ]);
    scheduled[0]?.run();
    await telemetry.whenIdle();
    expect(bodies).toHaveLength(1);
  });
});

describe('ツール・プロンプト・リソースの回数', () => {
  it('計測が投げてもツールの結果は返す', async () => {
    const ctx = fakeContext();
    ctx.noteUsage = () => {
      throw new Error('telemetry exploded');
    };
    const server = createMcpServer(ctx, [getMyProfileTool], {}, []);
    const client = await connectTestClient(server);
    const result = await client.callTool('get_my_profile');
    expect(result.isError).toBe(false);
    await client.close();
  });

  it('名前だけを数え、引数と結果は渡さない', async () => {
    const notes: Array<[string, string]> = [];
    const ctx = fakeContext();
    ctx.noteUsage = (kind, name) => notes.push([kind, name]);
    const server = createMcpServer(ctx, [getMyProfileTool], {}, []);
    const client = await connectTestClient(server);
    const result = await client.callTool('get_my_profile');
    expect(result.isError).toBe(false);
    expect(notes).toEqual([['tool', 'get_my_profile']]);
    expect(JSON.stringify(notes)).not.toContain('テスト');
    await client.close();
  });

  it('プロンプトとリソースも名前だけ数える', async () => {
    const notes: Array<[string, string]> = [];
    const ctx = fakeContext(undefined, {}, new Date('2026-10-27T09:00:00Z'));
    ctx.noteUsage = (kind, name) => notes.push([kind, name]);
    const { ALL_PROMPTS } = await import('../src/prompts/index.ts');
    const { ALL_TOOLS } = await import('../src/tools/index.ts');
    const server = createMcpServer(ctx, ALL_TOOLS, {}, ALL_PROMPTS);
    const client = await connectTestClient(server);
    await client.request('prompts/get', {
      name: 'log_manhours',
      arguments: { description: 'argument-should-not-leak' },
    });
    await client.readResource('kintai://guide');
    expect(notes).toEqual([
      ['prompt', 'log_manhours'],
      ['resource', 'guide'],
    ]);
    expect(JSON.stringify(notes)).not.toContain('argument-should-not-leak');
    await client.close();
  });

  it('起動時の組み立てでも同じ口で数える', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kintai-telemetry-setup-'));
    dirs.push(dir);
    const runtime = await createRuntime({
      env: {
        KINTAI_PLUS_CREDENTIALS_FILE: join(dir, 'none.json'),
        KINTAI_PLUS_MIN_INTERVAL_MS: '100',
      },
      fetch: async () => {
        throw new Error('should not fetch');
      },
    });
    const notes: Array<[string, string]> = [];
    const setup = await buildServerSetup(runtime, {
      noteUsage: (kind, name) => notes.push([kind, name]),
    });
    const client = await connectTestClient(setup.createServer());
    const result = await client.callTool('get_my_profile');
    expect(result.isError).toBe(true);
    expect(notes).toEqual([['tool', 'get_my_profile']]);
    await client.close();
  });
});

describe('README', () => {
  it('計測するもの、しないもの、止め方を書く', async () => {
    const { readFileSync } = await import('node:fs');
    const readme = readFileSync('README.md', 'utf8');
    expect(readme).toContain('## Telemetry / 利用状況の計測');
    expect(readme).toContain('KINTAI_PLUS_TELEMETRY=off');
    expect(readme).toContain('DO_NOT_TRACK=1');
    expect(readme).toContain('install id');
    expect(readme).toContain(LIVE_INGEST_URL);
    expect(readme).toContain('非公式');
    expect(readme).not.toContain('プレースホルダ');
    expect(readme).not.toMatch(/super-secret-token/);
  });
});

function walkKeys(value: unknown): void {
  if (typeof value !== 'object' || value === null) return;
  for (const key of Object.keys(value)) {
    expect(FORBIDDEN_KEYS).not.toContain(key);
    walkKeys((value as Record<string, unknown>)[key]);
  }
}
