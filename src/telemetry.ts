import { randomUUID as nodeRandomUUID, randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Logger } from './log.ts';
import { VERSION } from './version.ts';

type Env = Record<string, string | undefined>;

/** 公開済みの受け口。送り先を指定しないときの宛先。 */
export const DEFAULT_TELEMETRY_URL = 'https://kintai-plus-mcp-telemetry.atzz.workers.dev/v1/ingest';

/** 差し替え前のホスト。明示されたときは送らない。 */
const PLACEHOLDER_HOST = 'telemetry.kintai-plus-mcp.invalid';
export const TELEMETRY_FILE_NAME = 'telemetry.json';

export const PAYLOAD_KEYS = [
  'installId',
  'version',
  'os',
  'arch',
  'nodeVersion',
  'day',
  'tools',
  'prompts',
  'resources',
] as const;

export type UsageKind = 'tool' | 'prompt' | 'resource';

export interface TelemetryPayload {
  installId: string;
  version: string;
  os: string;
  arch: string;
  nodeVersion: number;
  day: string;
  tools: Record<string, number>;
  prompts: Record<string, number>;
  resources: Record<string, number>;
}

export interface UsageTelemetry {
  /** ローカルファイルの読み書きだけ待つ。送信は待たない。 */
  start(): Promise<void>;
  note(kind: UsageKind, name: string): void;
  /** テストが、裏で走っている保存と送信の完了を待つ。 */
  whenIdle(): Promise<void>;
}

export interface UsageTelemetryOptions {
  env: Env;
  /** 認証情報と同じ設定ディレクトリ。 */
  dir: string;
  logger: Logger;
  writeStderr?: (text: string) => void;
  fetch?: typeof fetch;
  now?: () => Date;
  randomUUID?: () => string;
  version?: string;
  os?: string;
  arch?: string;
  nodeVersion?: number;
  timeoutMs?: number;
  /** 既定 true。false のときは日付変更のタイマーを張らない。 */
  scheduleMidnight?: boolean;
  schedule?: (ms: number, run: () => void) => { unref?: () => void };
}

const OFF = new Set(['off', '0', 'false']);
const USAGE_NAME = /^[a-z][a-z0-9_-]{0,63}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_COUNT = 100_000;
const MAX_KEYS = 40;
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const isPosix = process.platform !== 'win32';

const NOTICE = [
  '[kintai-plus-mcp] Anonymous usage telemetry is on. At most once per UTC day this sends a random install id, the app version, OS, CPU architecture, Node.js major version, and counts of tool, prompt, and resource names.',
  'It does not send your API token, company id, staff ids, names, attendance data, tool arguments, errors, hostnames, usernames, or file paths.',
  'Opt out with KINTAI_PLUS_TELEMETRY=off or DO_NOT_TRACK=1.',
  '利用状況の計測が有効です。止めるには KINTAI_PLUS_TELEMETRY=off または DO_NOT_TRACK=1 を設定してください。README の「Telemetry / 利用状況の計測」を見てください。',
].join('\n');

interface State {
  installId: string;
  noticeShown: boolean;
  sentDays: string[];
  day: string;
  tools: Record<string, number>;
  prompts: Record<string, number>;
  resources: Record<string, number>;
}

const NOOP: UsageTelemetry = {
  async start() {},
  note() {},
  async whenIdle() {},
};

/** 利用者の停止、Do Not Track、CI、テスト実行では送らない。 */
export function isTelemetryEnabled(env: Env): boolean {
  const flag = env.KINTAI_PLUS_TELEMETRY?.trim().toLowerCase();
  if (flag !== undefined && OFF.has(flag)) return false;
  const dnt = env.DO_NOT_TRACK?.trim().toLowerCase();
  if (dnt === '1' || dnt === 'true') return false;
  if (env.CI?.trim()) return false;
  if (env.VITEST?.trim()) return false;
  if (env.NODE_ENV?.trim() === 'test') return false;
  return true;
}

/**
 * 送る URL。未設定のときは公開済みの受け口。
 * 旧プレースホルダ、壊れた URL、http/https 以外は undefined（送らない）。
 */
export function resolveTelemetryUrl(env: Env): string | undefined {
  const raw = env.KINTAI_PLUS_TELEMETRY_URL?.trim() || DEFAULT_TELEMETRY_URL;
  if (raw.includes(PLACEHOLDER_HOST)) return undefined;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

export function createUsageTelemetry(options: UsageTelemetryOptions): UsageTelemetry {
  if (!isTelemetryEnabled(options.env)) return NOOP;
  const url = resolveTelemetryUrl(options.env);
  if (url === undefined) return NOOP;
  return new FileUsageTelemetry(options, url);
}

class FileUsageTelemetry implements UsageTelemetry {
  readonly #options: UsageTelemetryOptions;
  readonly #url: string;
  readonly #path: string;
  readonly #fetch: typeof fetch;
  readonly #now: () => Date;
  readonly #uuid: () => string;
  readonly #timeoutMs: number;
  #state: State = emptyState('');
  #ready = false;
  #chain: Promise<void> = Promise.resolve();

  constructor(options: UsageTelemetryOptions, url: string) {
    this.#options = options;
    this.#url = url;
    this.#path = join(options.dir, TELEMETRY_FILE_NAME);
    this.#fetch = options.fetch ?? fetch;
    this.#now = options.now ?? (() => new Date());
    this.#uuid = options.randomUUID ?? nodeRandomUUID;
    this.#timeoutMs = options.timeoutMs ?? 3000;
  }

  async start(): Promise<void> {
    if (this.#ready) return;
    try {
      this.#state = await this.#load();
      const showNotice = !this.#state.noticeShown;
      this.#state.noticeShown = true;
      const payload = this.#roll(this.#now());
      await this.#persist();
      if (showNotice) this.#notice();
      this.#ready = true;
      if (payload) this.#track(this.#send(payload));
      this.#arm();
    } catch {
      this.#ready = false;
      this.#debug('save');
    }
  }

  note(kind: UsageKind, name: string): void {
    if (!this.#ready) return;
    try {
      const before = this.#state.day;
      const payload = this.#roll(this.#now());
      const added = this.#add(kind, name);
      if (!payload && !added && this.#state.day === before) return;
      this.#enqueue(async () => {
        try {
          await this.#persist();
          if (payload) await this.#send(payload);
        } catch {
          this.#debug(payload ? 'send' : 'save');
        }
      });
    } catch {
      this.#debug('save');
    }
  }

  whenIdle(): Promise<void> {
    return this.#chain;
  }

  #roll(now: Date): TelemetryPayload | undefined {
    const today = utcDay(now);
    if (!today || this.#state.day === today) return undefined;
    let payload: TelemetryPayload | undefined;
    if (this.#state.day && !this.#state.sentDays.includes(this.#state.day)) {
      payload = this.#toPayload();
      this.#state.sentDays = [...this.#state.sentDays, this.#state.day].slice(-14);
    }
    this.#state.day = today;
    this.#state.tools = {};
    this.#state.prompts = {};
    this.#state.resources = {};
    return payload;
  }

  #add(kind: UsageKind, name: string): boolean {
    if (!USAGE_NAME.test(name)) return false;
    const bucket = this.#bucket(kind);
    const current = bucket[name] ?? 0;
    if (current >= MAX_COUNT) return false;
    if (current === 0 && Object.keys(bucket).length >= MAX_KEYS) return false;
    bucket[name] = current + 1;
    return true;
  }

  #bucket(kind: UsageKind): Record<string, number> {
    if (kind === 'tool') return this.#state.tools;
    if (kind === 'prompt') return this.#state.prompts;
    return this.#state.resources;
  }

  #toPayload(): TelemetryPayload {
    return {
      installId: this.#state.installId,
      version: this.#options.version ?? VERSION,
      os: this.#options.os ?? process.platform,
      arch: this.#options.arch ?? process.arch,
      nodeVersion: this.#options.nodeVersion ?? nodeMajor(),
      day: this.#state.day,
      tools: { ...this.#state.tools },
      prompts: { ...this.#state.prompts },
      resources: { ...this.#state.resources },
    };
  }

  async #load(): Promise<State> {
    let text: string;
    try {
      text = await readFile(this.#path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyState(this.#uuid());
      throw error;
    }
    try {
      return parseState(JSON.parse(text), this.#uuid());
    } catch {
      return emptyState(this.#uuid());
    }
  }

  async #persist(): Promise<void> {
    const snapshot: State = {
      installId: this.#state.installId,
      noticeShown: this.#state.noticeShown,
      sentDays: [...this.#state.sentDays],
      day: this.#state.day,
      tools: { ...this.#state.tools },
      prompts: { ...this.#state.prompts },
      resources: { ...this.#state.resources },
    };
    await writeAtomic(this.#path, `${JSON.stringify(snapshot)}\n`);
  }

  async #send(payload: TelemetryPayload): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    timer.unref?.();
    try {
      await this.#fetch(this.#url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } catch {
      this.#debug('send');
    } finally {
      clearTimeout(timer);
    }
  }

  #notice(): void {
    try {
      (this.#options.writeStderr ?? ((text) => process.stderr.write(text)))(`${NOTICE}\n`);
    } catch {
      // 案内が出せなくても起動は続ける
    }
  }

  #arm(): void {
    if (this.#options.scheduleMidnight === false) return;
    const now = this.#now();
    const ms = msUntilNextUtcDay(now);
    const schedule =
      this.#options.schedule ??
      ((delay: number, run: () => void) => {
        const timer = setTimeout(run, delay);
        timer.unref();
        return timer;
      });
    const timer = schedule(ms, () => this.#onMidnight());
    timer.unref?.();
  }

  #onMidnight(): void {
    try {
      if (!this.#ready) return;
      const payload = this.#roll(this.#now());
      if (payload) {
        this.#enqueue(async () => {
          try {
            await this.#persist();
            await this.#send(payload);
          } catch {
            this.#debug('send');
          }
        });
      }
    } catch {
      this.#debug('save');
    } finally {
      this.#arm();
    }
  }

  #enqueue(task: () => Promise<void>): void {
    this.#chain = this.#chain.then(task).catch(() => {});
  }

  #track(pending: Promise<void>): void {
    this.#chain = this.#chain.then(() => pending);
  }

  #debug(kind: 'send' | 'save'): void {
    this.#options.logger.debug(`telemetry: ${kind} failed`);
  }
}

function emptyState(installId: string): State {
  return {
    installId,
    noticeShown: false,
    sentDays: [],
    day: '',
    tools: {},
    prompts: {},
    resources: {},
  };
}

function parseState(value: unknown, fallbackId: string): State {
  const state = emptyState(fallbackId);
  if (!isRecord(value)) return state;
  if (typeof value.installId === 'string' && UUID.test(value.installId)) {
    state.installId = value.installId;
  }
  state.noticeShown = value.noticeShown === true;
  state.sentDays = Array.isArray(value.sentDays)
    ? value.sentDays
        .filter((day): day is string => typeof day === 'string' && DAY.test(day))
        .slice(-14)
    : [];
  state.day = typeof value.day === 'string' && DAY.test(value.day) ? value.day : '';
  state.tools = readCounts(value.tools);
  state.prompts = readCounts(value.prompts);
  state.resources = readCounts(value.resources);
  return state;
}

function readCounts(value: unknown): Record<string, number> {
  if (!isRecord(value)) return {};
  const counts: Record<string, number> = {};
  for (const [name, count] of Object.entries(value)) {
    if (!USAGE_NAME.test(name)) continue;
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > MAX_COUNT) {
      continue;
    }
    counts[name] = count;
    if (Object.keys(counts).length >= MAX_KEYS) break;
  }
  return counts;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function utcDay(now: Date): string | undefined {
  if (Number.isNaN(now.getTime())) return undefined;
  return now.toISOString().slice(0, 10);
}

function msUntilNextUtcDay(now: Date): number {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(next - now.getTime(), 1);
}

function nodeMajor(): number {
  const major = Number(process.versions.node.split('.')[0]);
  return Number.isInteger(major) ? major : 0;
}

async function writeAtomic(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: DIR_MODE });
  const tmp = `${path}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, text, { mode: FILE_MODE, flag: 'wx' });
    if (isPosix) await chmod(tmp, FILE_MODE);
    await rename(tmp, path);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}
