const PAYLOAD_KEYS = [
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

const USAGE_NAME = /^[a-z][a-z0-9_-]{0,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:[-+][0-9A-Za-z.-]{1,20})?$/;
const OS = new Set(['aix', 'android', 'darwin', 'freebsd', 'linux', 'openbsd', 'sunos', 'win32']);
const ARCH = new Set([
  'arm',
  'arm64',
  'ia32',
  'loong64',
  'mips',
  'mipsel',
  'ppc',
  'ppc64',
  'riscv64',
  's390',
  's390x',
  'x64',
]);
const MAX_KEYS = 40;
const MAX_COUNT = 100_000;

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

/** 未知の項目は拒否する。名前と回数以外は残さない。 */
export function parseTelemetryPayload(value: unknown): TelemetryPayload | undefined {
  if (!isPlain(value)) return undefined;
  const keys = Object.keys(value);
  if (
    keys.length !== PAYLOAD_KEYS.length ||
    keys.some((key) => !PAYLOAD_KEYS.includes(key as never))
  ) {
    return undefined;
  }
  const installId = value.installId;
  const version = value.version;
  const os = value.os;
  const arch = value.arch;
  const nodeVersion = value.nodeVersion;
  const day = value.day;
  if (typeof installId !== 'string' || !UUID.test(installId)) return undefined;
  if (typeof version !== 'string' || !VERSION.test(version)) return undefined;
  if (typeof os !== 'string' || !OS.has(os)) return undefined;
  if (typeof arch !== 'string' || !ARCH.has(arch)) return undefined;
  if (typeof nodeVersion !== 'number' || !Number.isInteger(nodeVersion)) return undefined;
  if (nodeVersion < 18 || nodeVersion > 99) return undefined;
  if (typeof day !== 'string' || !isUtcDay(day)) return undefined;
  const tools = parseCounts(value.tools);
  const prompts = parseCounts(value.prompts);
  const resources = parseCounts(value.resources);
  if (!tools || !prompts || !resources) return undefined;
  return { installId, version, os, arch, nodeVersion, day, tools, prompts, resources };
}

function parseCounts(value: unknown): Record<string, number> | undefined {
  if (!isPlain(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.length > MAX_KEYS) return undefined;
  const counts: Record<string, number> = {};
  for (const key of keys) {
    if (!USAGE_NAME.test(key)) return undefined;
    const count = value[key];
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > MAX_COUNT) {
      return undefined;
    }
    counts[key] = count;
  }
  return counts;
}

function isUtcDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

function isPlain(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
