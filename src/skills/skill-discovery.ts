import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

export interface SkillInfo {
  name: string;
  description: string;
  shortDescription?: string;
  path: string;
  files: string[];
  bodyChars: number;
}

export interface SkillDetail extends SkillInfo {
  content: string;
}

function defaultSkillDirs(): string[] {
  if (process.env.MITOSIS_SKILLS_DIRS) {
    return process.env.MITOSIS_SKILLS_DIRS.split(':').filter(Boolean);
  }
  const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  return [
    join(homedir(), '.config', 'opencode', 'skills'),
    join(packageRoot, 'skills'),
  ];
}

interface ParsedFrontmatter {
  data: Record<string, string>;
  body: string;
  error?: string;
}

/** Strip wrapping quotes and a trailing ` # comment` that is not inside them. */
function cleanScalar(value: string): string {
  const quote = value[0];
  if ((quote === '"' || quote === "'") && value.endsWith(quote) && value.length > 1) {
    return value.slice(1, -1);
  }
  const comment = value.search(/\s#/);
  return (comment >= 0 ? value.slice(0, comment) : value).trim();
}

function parseFrontmatter(raw: string): ParsedFrontmatter {
  const data: Record<string, string> = {};
  // Normalize Windows checkouts before parsing frontmatter delimiters and keys.
  const text = raw.replace(/\r\n?/g, '\n');
  if (!text.startsWith('---')) return { data, body: text };
  const end = text.indexOf('\n---', 3);
  if (end < 0) {
    return { data, body: text, error: 'frontmatter opened with --- but never closed' };
  }

  const head = text.slice(3, end);
  let currentKey: string | undefined;
  let block: { style: '|' | '>'; indent: number; lines: string[] } | undefined;

  const flushBlock = () => {
    if (!currentKey || !block) return;
    data[currentKey] = block.style === '|' ? block.lines.join('\n') : block.lines.join(' ');
    block = undefined;
  };

  for (const rawLine of head.split('\n')) {
    const line = rawLine.replace(/\s+$/, '');
    if (block) {
      const indent = (line.match(/^\s*/) ?? [''])[0].length;
      if (line.trim() === '' || indent >= block.indent) {
        block.lines.push(line.trim());
        continue;
      }
      flushBlock();
    }
    if (!line.trim()) continue;
    const m = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!m) {
      // Continuation of a wrapped value; keeps `description: >` and plain wraps working.
      if (currentKey && /^\s+/.test(line)) {
        data[currentKey] = `${data[currentKey]} ${line.trim()}`.trim();
      }
      continue;
    }
    const key = m[1];
    const value = m[2].trim();
    currentKey = key;
    // Block scalars may carry chomping/indentation indicators (`>-`, `|+2`).
    const blockMatch = /^([|>])[+-]?\d*$/.exec(value);
    if (blockMatch) {
      block = {
        style: blockMatch[1] as '|' | '>',
        indent: (line.match(/^\s*/) ?? [''])[0].length + 2,
        lines: [],
      };
      data[key] = '';
      continue;
    }
    data[key] = cleanScalar(value);
  }
  flushBlock();

  return { data, body: text.slice(end + 4).trim() };
}

const MAX_SKILL_FILE_BYTES = 500_000;

/** Read a regular file inside a skill. Any symlink on the way, or an oversized file, is refused. */
function readSkillFile(root: string, file: string): string {
  const path = join(root, file);
  if (realpathSync(path) !== path) throw new Error('symlinked files are not served');
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(descriptor);
    if (!info.isFile()) throw new Error('not a regular file');
    if (info.size >= MAX_SKILL_FILE_BYTES) throw new Error('file is too large');
    return readFileSync(descriptor, 'utf8');
  } finally {
    closeSync(descriptor);
  }
}

function canonicalRoots(dirs: string[]): string[] {
  return dirs.flatMap((dir) => {
    try { return [realpathSync(dir)]; } catch { return []; }
  });
}

/** Directories a top-level skill link may lead into, besides the configured skill directories. */
function trustedLinkRoots(): string[] {
  return canonicalRoots((process.env.MITOSIS_TRUSTED_SKILL_ROOTS ?? '').split(':').filter((dir) => isAbsolute(dir)));
}

function listFilesRecursive(dir: string, base: string, out: string[], depth = 0): void {
  if (depth > 3) return;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.startsWith('.')) continue;
    const full = join(dir, e);
    let st;
    try {
      st = lstatSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) listFilesRecursive(full, base, out, depth + 1);
    else if (st.isFile() && st.size < MAX_SKILL_FILE_BYTES) out.push(full.slice(base.length + 1));
  }
}

/**
 * Local skill-catalog discovery (opencode AgentSkills layout: one dir per
 * skill with SKILL.md frontmatter). Read-only: never executes skill scripts.
 */
export class SkillDiscovery {
  private cache: { key: string; at: number; skills: SkillInfo[] } | undefined;
  /** Files that looked like skills but could not be parsed (name -> reason). */
  private parseErrors = new Map<string, string>();
  private readonly cacheTtlMs = 10000;

  /** Scan with short TTL cache (per directory-set) so hot guidance paths
   *  don't re-read every SKILL.md on each call. */
  scan(dirs: string[] = defaultSkillDirs()): SkillInfo[] {
    const key = JSON.stringify([dirs, process.env.MITOSIS_TRUSTED_SKILL_ROOTS]);
    const now = Date.now();
    if (this.cache && this.cache.key === key && now - this.cache.at < this.cacheTtlMs) {
      return this.cache.skills;
    }
    const skills = this.scanFresh(dirs);
    this.cache = { key, at: now, skills };
    return skills;
  }

  clearCache(): void {
    this.cache = undefined;
    this.parseErrors.clear();
  }

  /** Parse failures observed by the last scan, for honest "not found" answers. */
  parseFailures(): Array<{ skill: string; reason: string }> {
    return [...this.parseErrors.entries()].map(([skill, reason]) => ({ skill, reason }));
  }

  private scanFresh(dirs: string[]): SkillInfo[] {
    this.parseErrors.clear();
    const trusted = [...canonicalRoots(dirs), ...trustedLinkRoots()];
    const skills: SkillInfo[] = [];
    const seen = new Set<string>();
    for (const dir of dirs) {
      let entries: string[];
      try {
        entries = readdirSync(dir);
      } catch {
        continue;
      }
      for (const e of entries) {
        if (e.startsWith('.')) continue;
        const entryPath = join(dir, e);
        const skillFile = join(entryPath, 'SKILL.md');
        try {
          const skillDir = realpathSync(entryPath);
          if (lstatSync(entryPath).isSymbolicLink() && !trusted.some((root) => skillDir.startsWith(root + sep))) {
            this.parseErrors.set(e, `${entryPath}: links outside the trusted skill roots (MITOSIS_TRUSTED_SKILL_ROOTS)`);
            continue;
          }
          if (!lstatSync(join(skillDir, 'SKILL.md'), { throwIfNoEntry: false })) continue;
          let text: string;
          try {
            text = readSkillFile(skillDir, 'SKILL.md');
          } catch (error) {
            this.parseErrors.set(e, `${skillFile}: ${error instanceof Error && !('code' in error) ? error.message : 'unreadable'}`);
            continue;
          }
          const { data, body, error } = parseFrontmatter(text);
          if (error) {
            this.parseErrors.set(e, `${skillFile}: ${error}`);
            continue;
          }
          const name = data.name || e;
          if (seen.has(name)) continue;
          const files: string[] = [];
          listFilesRecursive(skillDir, skillDir, files);
          seen.add(name);
          skills.push({
            name,
            description: data.description || '',
            shortDescription: data['short-description'],
            path: skillDir,
            files,
            bodyChars: body.length,
          });
        } catch {
          continue;
        }
      }
    }
    return skills.sort((a, b) => a.name.localeCompare(b.name));
  }

  search(query: string, dirs?: string[]): SkillInfo[] {
    const words = query.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 2);
    if (!words.length) return [];
    return this.scan(dirs)
      .map(s => {
        const hay = `${s.name} ${s.description} ${s.shortDescription || ''}`.toLowerCase();
        const score = words.reduce((n, w) => n + (hay.includes(w) ? 1 : 0), 0);
        return { s, score };
      })
      .filter(({ score }) => score > 0)
      .sort((a, b) => b.score - a.score)
      .map(({ s }) => s);
  }

  get(name: string, dirs?: string[], file = 'SKILL.md'): SkillDetail | undefined {
    const result = this.lookup(name, dirs, file);
    return result.detail;
  }

  /** Like get(), but says why a lookup failed: the skill, the path, or the file. */
  lookup(name: string, dirs?: string[], file = 'SKILL.md'): SkillLookup {
    const found = this.scan(dirs).find(s => s.name === name);
    if (!found) return { ok: false, reason: 'unknown_skill' };
    if (!file || file.startsWith('/') || file.includes('\\') || file.includes('\0') || file.split('/').includes('..')) {
      return { ok: false, reason: 'path_not_allowed' };
    }
    if (!found.files.includes(file)) return { ok: false, reason: 'file_not_in_skill', available: found.files };
    try {
      // Checked again on every read: the cached listing may be older than the files.
      const text = readSkillFile(found.path, file);
      const { body } = parseFrontmatter(text);
      return { ok: true, detail: { ...found, content: body } };
    } catch {
      return { ok: false, reason: 'file_not_in_skill', available: found.files };
    }
  }
}

export interface SkillLookup {
  ok: boolean;
  detail?: SkillDetail;
  reason?: 'unknown_skill' | 'path_not_allowed' | 'file_not_in_skill';
  /** Files the skill does have, set when reason is file_not_in_skill. */
  available?: string[];
}

let shared: SkillDiscovery | undefined;

/** Process-wide skill catalog (scan is cheap; always fresh per call site). */
export function sharedSkills(): SkillDiscovery {
  if (!shared) shared = new SkillDiscovery();
  return shared;
}
