/**
 * What a model may run on its own. The local engine is a tiny function caller
 * that cannot tell "delete x" from "do not delete x" or "how do I delete x", so
 * agent_run and sequentialthinking only observe by default; anything else is
 * returned to the caller as a proposal. workflow_orchestrator is unaffected:
 * its steps are written by the caller.
 */
import { stripNegated } from './task-intents.js';

const OBSERVING_TOOLS: ReadonlySet<string> = new Set([
  'read_file', 'read_multiple_files', 'list_directory', 'search_in_files', 'find_files', 'get_file_info',
  'get_current_time', 'convert_time',
  'google_search', 'extract_content', 'wikipedia_search', 'wikipedia_get', 'academic_search', 'fact_checker',
  'search_nodes', 'open_nodes', 'read_graph', 'get_session_context',
  'device_list', 'device_info', 'ui_dump', 'ui_find_element', 'app_list', 'app_current', 'screenshot',
  'browser_get_state', 'browser_get_content', 'browser_observe', 'browser_screenshot',
  'list_skills', 'search_skills', 'get_skill', 'get_prompt', 'search_prompts',
]);

/** Arguments that are programs: a partial quote of one is a different program. */
const PROGRAM_ARGUMENT = /^(?:command|cmd|script|code|query|sql)$/i;

/**
 * True when the task names this exact value, standing on its own. "/srv/a" is
 * not named by "/srv/a/b" or "/srv/app", case matters, and part of a quoted
 * name is not the name.
 */
function namedInTask(task: string, value: string, wholeClause: boolean): boolean {
  if (!value.trim() || value.split(/[\\/\s]+/).includes('..')) return false;
  const quoted = [...task.matchAll(/"[^"\n]*"|\x60[^\x60\n]*\x60|“[^”\n]*”|(?<!\w)'[^'\n]*'(?!\w)/g)]
    .map((match) => ({ start: match.index + 1, end: match.index + match[0].length - 1 }));
  for (let start = task.indexOf(value); start >= 0; start = task.indexOf(value, start + 1)) {
    const end = start + value.length;
    const span = quoted.find((quote) => start < quote.end && end > quote.start);
    if (span) {
      if (span.start === start && span.end === end) return true;
      continue;
    }
    const before = start === 0 || /[\s(]/.test(task[start - 1]);
    const after = wholeClause ? /^\s*[.!]?\s*(?:\n|$)/.test(task.slice(end)) : /^(?:[.,;:!)]*(?:\s|$))/.test(task.slice(end));
    if (before && after) return true;
  }
  return false;
}

/** True when every string comes from the task, and every switch turned on is mentioned in it. */
function argsNamedInTask(task: string, args: unknown, key = ''): boolean {
  if (typeof args === 'string') return namedInTask(task, args, PROGRAM_ARGUMENT.test(key));
  if (args === true) return key !== '' && task.toLowerCase().includes(key.toLowerCase());
  if (Array.isArray(args)) return args.every((item) => argsNamedInTask(task, item, key));
  if (args && typeof args === 'object') return Object.entries(args).every(([name, value]) => argsNamedInTask(task, value, name));
  return true;
}

/** Why this call must not run unattended, or undefined when it may. */
export function autoExecutionBlocker(task: string, tool: string, args: unknown): string | undefined {
  if (OBSERVING_TOOLS.has(tool.replace(/^hela_[a-z]+_/, ''))) return undefined;
  const proposal = `${tool} ${JSON.stringify(args ?? {}).slice(0, 300)}`;
  if (process.env.HELA_AGENT_ALLOW_WRITES?.toLowerCase() !== 'true') {
    return `not run: ${proposal} can change state. Run it yourself, or set HELA_AGENT_ALLOW_WRITES=true`;
  }
  if (stripNegated(task) !== task.trim() || task.includes('?') || !argsNamedInTask(task, args)) {
    return `not run: ${proposal}. The task is negated or a question, or an argument is not in it`;
  }
  return undefined;
}
