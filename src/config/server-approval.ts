import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

/**
 * Which MCP server definitions may be started, and with which environment.
 *
 * A definition found in the current workspace is only data: cloning a
 * repository must not be enough to run its commands. Definitions are trusted
 * when they come from the user's own config files or the process environment,
 * or when the operator approved that exact file in MITOSIS_APPROVED_CONFIGS.
 */
export type ServerTrust = 'approved' | 'catalog' | 'unapproved';

const MAX_CONFIG_BYTES = 1024 * 1024;
const HOME_CONFIGS = [
  ['.cursor', 'mcp.json'],
  ['.config', 'mcp', 'servers.json'],
  ['.mcp', 'servers.json'],
  ['.config', 'mcp', 'discovery-config.json'],
  ['.mcp', 'discovery-config.json'],
];

export interface ConfigSource {
  content: string;
  /** home: one of the user's fixed config files. digest: approved by path and hash. */
  trust: 'home' | 'digest' | undefined;
}

/** Operator approvals: canonical path -> accepted SHA-256 digests. Malformed entries approve nothing. */
function approvedDigests(raw: string | undefined): Map<string, Set<string>> {
  const approved = new Map<string, Set<string>>();
  if (!raw?.trim()) return approved;
  let entries: unknown;
  try { entries = JSON.parse(raw); } catch { entries = undefined; }
  if (!Array.isArray(entries)) {
    console.error('MITOSIS_APPROVED_CONFIGS ignored: expected a JSON array of {"path","sha256"}');
    return approved;
  }
  entries.forEach((entry, index) => {
    const { path, sha256 } = (entry ?? {}) as { path?: unknown; sha256?: unknown };
    if (typeof path !== 'string' || !isAbsolute(path) || resolve(path) !== path
      || typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(sha256)) {
      console.error(`MITOSIS_APPROVED_CONFIGS entry ${index} ignored: needs an absolute canonical path and a 64-digit sha256`);
      return;
    }
    approved.set(path, (approved.get(path) ?? new Set()).add(sha256.toLowerCase()));
  });
  return approved;
}

async function isHomeConfig(canonical: string): Promise<boolean> {
  for (const parts of HOME_CONFIGS) {
    if (await realpath(join(homedir(), ...parts)).catch(() => undefined) === canonical) return true;
  }
  return false;
}

/** Read a config once; the approval covers exactly the bytes that are returned. */
export async function readConfigSource(path: string): Promise<ConfigSource> {
  const canonical = await realpath(resolve(path));
  const handle = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let bytes: Buffer;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_CONFIG_BYTES) throw new Error(`not a readable config file: ${path}`);
    bytes = await handle.readFile();
  } finally {
    await handle.close();
  }
  const content = bytes.toString('utf8');
  if (await isHomeConfig(canonical)) return { content, trust: 'home' };
  const digest = createHash('sha256').update(bytes).digest('hex');
  return { content, trust: approvedDigests(process.env.MITOSIS_APPROVED_CONFIGS).get(canonical)?.has(digest) ? 'digest' : undefined };
}

const INHERITED = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TMPDIR',
  'SYSTEMROOT', 'SYSTEMDRIVE', 'COMSPEC', 'PATHEXT', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP',
];

/** Variables that make a program load extra code, whatever command was approved. */
const CODE_LOADING = new RegExp(`^(?:${[
  'LD_.*', 'DYLD_.*', 'BASH_FUNC_.*', 'NODE_OPTIONS', 'NODE_PATH', 'NODE_REPL_EXTERNAL_MODULE',
  'PYTHONPATH', 'PYTHONHOME', 'PYTHONSTARTUP', 'PYTHONINSPECT', 'PYTHONUSERBASE', 'BASH_ENV', 'ENV', 'ZDOTDIR',
  'PROMPT_COMMAND', 'SHELLOPTS', 'BASHOPTS', 'IFS', 'PERL5LIB', 'PERL5OPT', 'PERL5DB', 'RUBYOPT', 'RUBYLIB',
  'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'JDK_JAVA_OPTIONS', 'CLASSPATH', 'DOTNET_STARTUP_HOOKS',
  'DOTNET_ADDITIONAL_DEPS', 'DOTNET_SHARED_STORE', 'CORECLR_.*', 'GCONV_PATH', 'GIT_SSH', 'GIT_SSH_COMMAND',
].join('|')})$`, 'i');

const contains = (parent: string, child: string) => {
  const rest = relative(parent, child);
  return rest === '' || (rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest));
};

/** PATH without relative entries and without directories inside the workspace. */
function safePath(value: string): string {
  const workspace = process.cwd();
  // Started from $HOME or above, "the workspace" would swallow the user's own bin directories.
  const isWorkspace = !contains(workspace, homedir());
  const separator = process.platform === 'win32' ? ';' : ':';
  return value.split(separator)
    .filter((entry) => isAbsolute(entry) && !(isWorkspace && contains(workspace, resolve(entry))))
    .join(separator);
}

/** Environment for a configured server: a small platform baseline plus what its own definition grants. */
export function buildServerEnv(granted: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of INHERITED) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  const entries = Object.entries(granted);
  if (entries.length > 64) throw new Error('server env has more than 64 variables');
  const exceptions = new Set((process.env.MITOSIS_ALLOW_SERVER_ENV ?? '').split(',').map((name) => name.trim()).filter(Boolean));
  for (const [name, value] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name)) throw new Error('server env has an invalid variable name');
    if (typeof value !== 'string' || value.includes('\0') || value.length > 32_768) throw new Error(`server env has an invalid value for ${name}`);
    if (CODE_LOADING.test(name) && !exceptions.has(name)) {
      throw new Error(`server env sets ${name}, which can load other code; list it in MITOSIS_ALLOW_SERVER_ENV to permit it`);
    }
    env[name] = value;
  }
  if (env.PATH !== undefined) env.PATH = safePath(env.PATH);
  return env;
}
