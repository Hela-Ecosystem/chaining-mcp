/**
 * What a model may run on its own. The local engine is a tiny function caller
 * that cannot tell "delete x" from "do not delete x" or "how do I delete x", so
 * agent_run and sequentialthinking only observe by default; anything else is
 * returned to the caller as a proposal. workflow_orchestrator is unaffected:
 * its steps are written by the caller.
 */
import { argsGrounded, stripNegated } from './task-intents.js';

const OBSERVING_TOOLS: ReadonlySet<string> = new Set([
  'read_file', 'read_multiple_files', 'list_directory', 'search_in_files', 'find_files', 'get_file_info',
  'get_current_time', 'convert_time',
  'google_search', 'extract_content', 'wikipedia_search', 'wikipedia_get', 'academic_search', 'fact_checker',
  'search_nodes', 'open_nodes', 'read_graph', 'get_session_context',
  'device_list', 'device_info', 'ui_dump', 'ui_find_element', 'app_list', 'app_current', 'screenshot',
  'browser_get_state', 'browser_get_content', 'browser_observe', 'browser_screenshot',
  'list_skills', 'search_skills', 'get_skill', 'get_prompt', 'search_prompts',
]);

/** Why this call must not run unattended, or undefined when it may. */
export function autoExecutionBlocker(task: string, tool: string, args: unknown): string | undefined {
  if (OBSERVING_TOOLS.has(tool.replace(/^hela_[a-z]+_/, ''))) return undefined;
  const proposal = `${tool} ${JSON.stringify(args ?? {}).slice(0, 300)}`;
  if (process.env.HELA_AGENT_ALLOW_WRITES?.toLowerCase() !== 'true') {
    return `not run: ${proposal} can change state. Run it yourself, or set HELA_AGENT_ALLOW_WRITES=true`;
  }
  if (stripNegated(task) !== task.trim() || task.includes('?') || !argsGrounded(task, args)) {
    return `not run: ${proposal}. The task is negated or a question, or an argument is not in it`;
  }
  return undefined;
}
