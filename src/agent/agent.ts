import { AgentDecisionSchema, AgentPlanStepSchema, type AgentDecision, type AgentPlan, type ModelProvider, type ModelRequest } from './schemas.js';
import { NeedleProvider } from './needle-provider.js';
import { confidentToolForClause, currentTimeTools, orderCanonicalTools, rankToolsForTask, scopeToolsForTask, type ToolDecl } from './capability-graph.js';
import { argsGrounded, intentTools, isTaskSettled, READ_ONLY_INTENT_TOOLS, splitClauses, stripNegated } from './task-intents.js';
import { recallEpisodicMemory, retainWorkflowDecision } from './episodic-retention.js';
import { OpenRouterProvider } from './openrouter-provider.js';
import type { AgentStateManager, TerminationReason } from './state.js';
import { sharedAgentState } from './state.js';
import { EscalationController, escalationPolicyFromEnv, type EscalationPolicy, type EscalationRecord, type EscalationTrigger } from './escalation.js';
import { escalationProviderAvailable } from './diagnostics.js';
import { toolResultError } from './execution-result.js';

export interface AgentLoopLimits { maxIterations: number; maxToolCalls: number; maxExecutionMs: number }
export interface AgentToolExecutor { executeTool(tool: string, args: unknown, signal?: AbortSignal): Promise<unknown> }
export interface AgentRunInput {
  task: string;
  toolSchemas: Array<{ name: string; description?: string; schema?: unknown }>;
  executor: AgentToolExecutor;
  signal?: AbortSignal;
  limits?: Partial<AgentLoopLimits>;
  /** Test seam: override the default Needle-first / OpenRouter-escalation pair. */
  providers?: { primary?: ModelProvider; escalation?: ModelProvider };
  /** Opt-in agent state recording (Milestone 4). Absent = no recording. */
  state?: { manager: AgentStateManager; sessionId?: string; workflowId?: string };
  /** Escalation budget override (Milestone 6). Absent = env/defaults. */
  escalationPolicy?: EscalationPolicy;
  /** Task-relevant prompt guidance (built by buildGuidance). Appended to turn-1 context only. */
  guidance?: string;
  /** P1-C4: capability-first routing — scope the planner's tool list to the
   *  task's capabilities. Default off (full catalog, behavior unchanged). */
  capabilityRouting?: boolean;
  /** Veto for unattended execution; the reason is handed back to the caller. */
  blocker?: (task: string, tool: string, args: unknown) => string | undefined;
}

const DEFAULT_LIMITS: AgentLoopLimits = { maxIterations: 8, maxToolCalls: 12, maxExecutionMs: 60000 };

/** Internal control-flow marker: primary chose `escalate`, hand turn to escalation. */
class EscalateSignal extends Error {
  constructor(public reason: string) { super(reason); }
}

/** Internal control-flow marker: escalation needed but NO provider key is
 *  configured — hand control back to the calling agent (auto-detected). */
class HandoffSignal extends Error {
  constructor(public reason: string) { super(reason); }
}

function compact(value: unknown, max = 160): string {
  const s = typeof value === 'string' ? value : JSON.stringify(value) ?? String(value);
  return s.length > max ? s.slice(0, max) + '…' : s;
}

/** True when text carries the native Needle contract ({type, function_calls}). */
function looksNative(text: string): boolean {
  try {
    const p = JSON.parse(text);
    return !!p && typeof p.type === 'string' && Array.isArray((p as { function_calls?: unknown }).function_calls);
  } catch {
    return false;
  }
}

type NeedleApi = Pick<NeedleProvider, 'isConfidentFor' | 'confidenceOf'> | null;

/**
 * Translate one raw model output into a strict AgentDecision. Shared by the
 * full loop and the single-step (sequentialthinking) path.
 */
export function translateNativeDecision(rawText: string, needleApi: NeedleApi, task = ''): string {
  if (!looksNative(rawText)) return rawText;
  try {
    const native = JSON.parse(rawText);
    const calls = native.function_calls || [];
    if (native.type === 'respond') {
      return JSON.stringify({ action: 'complete', result: native.reasoning || calls, reasoning: native.reasoning });
    } else if (!calls.length) {
      return JSON.stringify({ action: 'escalate', reason: 'needle refused: no declared tool serves this request', context: native });
    } else if (needleApi && !needleApi.isConfidentFor(rawText, [calls[0].name]) && !corroborates(task, calls[0])) {
      return JSON.stringify({ action: 'escalate', reason: `needle confidence ${needleApi.confidenceOf(rawText)} below threshold`, context: native });
    }
    return JSON.stringify({ action: 'call_tool', tool: calls[0].name, args: calls[0].arguments || {}, reasoning: native.reasoning });
  } catch {
    return rawText;
  }
}

/** A hesitant call still runs when it only observes, the lexicon names the same tool and it invents no argument. */
const corroborates = (task: string, call: { name: string; arguments?: unknown }): boolean =>
  READ_ONLY_INTENT_TOOLS.has(call.name)
  && splitClauses(stripNegated(task)).some(clause => intentTools(clause).includes(call.name) && argsGrounded(clause, call.arguments));

export function parseDecision(rawText: string): AgentDecision {
  const cleaned = rawText.replace(/```json/g, '').replace(/```/g, '').trim();
  return AgentDecisionSchema.parse(JSON.parse(cleaned));
}

type AgentObservation =
  | { tool: string; args: unknown; result?: unknown; error?: string }
  | { rejectedUnknownTool: string }
  | { revised: string }
  | { escalated: string }
  | { malformedOutput: string };

function buildObservation(task: string, tools: AgentRunInput['toolSchemas'], history: AgentObservation[], guidance?: string): string {
  const toolList = tools.map(t => `- ${t.name}${t.description ? ': ' + compact(t.description, 80) : ''}`).slice(0, 20).join('\n');
  const guide = guidance ? `\n\nGuidance:\n${guidance}` : '';
  const trail = history.slice(-6).map((h, i) => {
    if ('tool' in h) return `${i + 1}. ${h.tool}(${compact(h.args ?? {}, 100)}) -> ${h.error ? 'ERROR ' + compact(h.error) : 'ok ' + compact(h.result)}`;
    if ('rejectedUnknownTool' in h) return `${i + 1}. rejected unknown tool ${h.rejectedUnknownTool}`;
    if ('revised' in h) return `${i + 1}. revised: ${compact(h.revised, 100)}`;
    if ('escalated' in h) return `${i + 1}. escalated: ${compact(h.escalated, 100)}`;
    return `${i + 1}. malformed output, retry`;
  }).join('\n');
  return `Task: ${compact(task, 300)}\n\nTools:\n${toolList}\n\nDone so far:\n${trail || '(nothing yet — pick the first tool call)'}${guide}`;
}

/**
 * Milestone 2: Needle-first agent loop with OpenRouter escalation.
 * Parses + validates every decision via AgentDecisionSchema; rejects unknown tools.
 */
export async function agentRun(input: AgentRunInput): Promise<{ decision: AgentDecision; toolCalls: number; iterations: number; escalated: boolean; sessionId?: string; escalations: EscalationRecord[]; handoff?: boolean; results?: Array<{ tool: string; result: unknown }> }> {
  const limits = { ...DEFAULT_LIMITS, ...input.limits };
  const t0 = Date.now();
  const needle = input.providers?.primary instanceof NeedleProvider
    ? input.providers.primary as NeedleProvider
    : (input.providers?.primary ? null : new NeedleProvider());
  const primary: ModelProvider = needle ?? input.providers!.primary!;
  const needleApi: Pick<NeedleProvider, 'isConfidentFor' | 'confidenceOf' | 'resetConversation' | 'stopServer'> | null = needle;
  const escalation: ModelProvider = input.providers?.escalation ?? new OpenRouterProvider();
  // P1-C4: capability-first scope (falls back to full catalog on no signal).
  const enableCapRouting = input.capabilityRouting ?? (process.env['HELA_CAPABILITY_ROUTING'] !== 'false');
  const clockTools = currentTimeTools(input.toolSchemas, input.task);
  const scope = enableCapRouting && !clockTools ? scopeToolsForTask(input.toolSchemas, input.task, { useEpisodicMemory: true }) : null;
  const toolSchemas = rankToolsForTask(clockTools ?? (scope?.scoped ? scope.tools : input.toolSchemas), input.task);
  // The engine cannot hold a large catalog; text models can.
  // Shortlisted from the same pool as the planner, so both see the same candidates.
  const primaryTools = needle ? shortlistTools(clockTools ?? input.toolSchemas, input.task) : toolSchemas;
  const knownTools = new Set([...toolSchemas, ...primaryTools].map(t => t.name));
  const history: AgentObservation[] = [];
  let toolCalls = 0;
  let lastSuccessfulCall: string | undefined;
  const successes = (): Array<{ tool: string; result: unknown }> =>
    history.flatMap(h => 'tool' in h && !h.error ? [{ tool: h.tool, result: h.result }] : []);

  const isPrimary = (p: ModelProvider): boolean => p === primary;
  const esc = new EscalationController(input.escalationPolicy ?? escalationPolicyFromEnv());
  const defaultEscalation = !input.providers?.escalation;
  const escalationUsable = !defaultEscalation || escalationProviderAvailable();
  let provider: ModelProvider = primary;
  const stated = input.state;
  const session = stated ? stated.manager.create(input.task, stated.sessionId, stated.workflowId) : undefined;
  const rec = (e: Parameters<AgentStateManager['record']>[1]): void => {
    if (stated && session) try { stated.manager.record(session.id, e); } catch { /* recording never breaks the loop */ }
  };
  const end = (reason: TerminationReason, detail?: string): void => {
    if (stated && session) try { stated.manager.terminate(session.id, reason, detail); } catch { /* best effort */ }
  };
  const handoff = (reason: string, iterations: number): { decision: AgentDecision; toolCalls: number; iterations: number; escalated: boolean; sessionId?: string; escalations: EscalationRecord[]; handoff: boolean; results: Array<{ tool: string; result: unknown }> } => {
    const decision = { action: 'escalate' as const, reason };
    rec({ kind: 'escalation', reason, provider: 'agent-handoff' });
    rec({ kind: 'decision', decision });
    end('escalated', reason);
    return { decision, toolCalls, iterations, escalated: true, sessionId: session?.id, escalations: esc.trail, handoff: true, results: successes() };
  };
  /** Single choke point for every provider switch: budgeted, recorded, one-way.
   *  Auto-detects the escalation provider: when none is configured, hands
   *  control back to the calling agent instead of attempting a dead-end call. */
  const doEscalate = (trigger: EscalationTrigger, detail?: string): void => {
    if (!escalationUsable) {
      throw new HandoffSignal(`no escalation provider configured (auto-detected none); handing control to the calling agent (${trigger}${detail ? ': ' + detail : ''})`);
    }
    esc.escalate(trigger, detail); // throws when budget spent
    provider = escalation;
    const reason = `${trigger}${detail ? ': ' + detail : ''}`;
    history.push({ escalated: reason });
    rec({ kind: 'escalation', reason, provider: 'escalation' });
  };
  const intercept = (e: unknown, iterations: number): ReturnType<typeof handoff> | null => {
    if (e instanceof HandoffSignal) return handoff(e.reason, iterations);
    return null;
  };
  if (clockTools?.length === 0) return handoff('No current-time tool is available for this request', 0);
  const primaryHealth: { ok: boolean; detail?: string } = await primary.health().catch(() => ({ ok: false, detail: 'health check threw' }));
  if (!primaryHealth.ok) {
    try {
      doEscalate('unhealthy_primary', primaryHealth.detail);
    } catch (e) {
      const h = intercept(e, 0);
      if (h) return h;
      end('provider_failure', e instanceof Error ? e.message : String(e));
      throw e;
    }
  }

  try {

  if (isPrimary(provider)) await needleApi?.resetConversation().catch(() => undefined);
  for (let i = 1; i <= limits.maxIterations; i++) {
    if (Date.now() - t0 > limits.maxExecutionMs) { end('time_limit'); throw new Error('agent loop: execution time limit exceeded'); }
    if (input.signal?.aborted) { end('aborted'); throw new Error('agent loop: aborted'); }

    const latest = history.at(-1);
    const prompt = (needleApi && isPrimary(provider) && latest && 'tool' in latest && !latest.error)
      ? `Result of ${latest.tool}: ${compact(latest.result, 400)}\nTask reminder: ${compact(input.task, 200)}`
      : needleApi && isPrimary(provider) && !history.length
        ? stripNegated(input.task).slice(0, 500)
        : buildObservation(
          input.task,
          toolSchemas,
          history,
          history.length ? undefined : [input.guidance, recallEpisodicMemory(input.task)].filter(Boolean).join('\n') || undefined
        );
    const req: ModelRequest = {
      prompt,
      systemPrompt: 'You are Mitosis agent runtime. Output exactly one JSON AgentDecision, no prose: {"action":"call_tool","tool":"...","args":{}} or {"action":"complete","result":...} or {"action":"escalate","reason":"..."} or {"action":"revise","note":"..."}. Call only tools relevant to the task and respect its restrictions. Complete only when you can answer the task. After a failed call, revise, retry, or escalate.',
      signal: input.signal,
      timeoutMs: 8000,
      tools: (isPrimary(provider) ? primaryTools : toolSchemas).map(t => ({ name: t.name, description: t.description, schema: t.schema })),
    };
    let res;
    try {
      res = await provider.generate(req);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (provider !== escalation) {
        try {
          doEscalate('provider_failure', msg);
        } catch (e) {
          const h = intercept(e, i);
          if (h) return h;
          end('provider_failure', e instanceof Error ? e.message : String(e));
          throw e;
        }
        continue;
      }
      end('provider_failure', msg);
      throw new Error(`agent loop: escalation provider failed after primary (${history.length} prior observations): ${msg}`);
    }
    // Native Needle contract → AgentDecision translation. Applies to the real
    // NeedleProvider and to any primary whose output carries the native shape
    // (type + function_calls); confidence gating only when a Needle API exists.
    let rawText = res.text;
    if (isPrimary(provider)) rawText = translateNativeDecision(rawText, needleApi, input.task);
    let decision: AgentDecision;
    try {
      decision = parseDecision(rawText);
    } catch {
      history.push({ malformedOutput: res.text.slice(0, 500) });
      rec({ kind: 'malformed_output', excerpt: res.text.slice(0, 200) });
      if (isPrimary(provider)) {
        try {
          doEscalate('malformed_output', res.text.slice(0, 200));
        } catch (e) {
          const h = intercept(e, i);
          if (h) return h;
          end('provider_failure', e instanceof Error ? e.message : String(e));
          throw e;
        }
        continue;
      }
      end('provider_failure', 'escalation returned malformed decision');
      throw new Error('agent loop: escalation provider returned malformed decision');
    }

    rec({ kind: 'decision', decision });
    if (decision.action === 'complete') {
      const calledTools = history.flatMap(h => 'tool' in h && !h.error ? [h.tool] : []);
      const errorCount = history.filter(h => ('tool' in h && h.error) || 'rejectedUnknownTool' in h || 'malformedOutput' in h).length;
      const failure = toolResultError(decision.result);
      if (failure || (!calledTools.length && (clockTools || toolCalls > 0))) {
        const note = failure ?? (clockTools ? 'Get a successful clock result before answering' : 'No tool call has succeeded');
        history.push({ revised: note });
        rec({ kind: 'revision', note });
        continue;
      }
      end(esc.escalated ? 'escalated' : 'completed');
      if (calledTools.length > 0) {
        retainWorkflowDecision(input.task, calledTools, {
          summary: 'completed agent run',
          escalated: esc.escalated,
          errorCount,
        });
      }
      return { decision, toolCalls, iterations: i, escalated: esc.escalated, sessionId: session?.id, escalations: esc.trail };
    }
    if (decision.action === 'escalate') {
      const trigger: EscalationTrigger = /refus/i.test(decision.reason) ? 'refusal'
        : /confidence/i.test(decision.reason) ? 'low_confidence'
        : /malformed/i.test(decision.reason) ? 'malformed_output' : 'provider_failure';
      try {
        doEscalate(trigger, decision.reason);
      } catch (e) {
        const h = intercept(e, i);
        if (h) return h;
        end('escalated', e instanceof Error ? e.message : String(e));
        throw e;
      }
      continue;
    }
    if (decision.action === 'revise') { history.push({ revised: decision.note }); rec({ kind: 'revision', note: decision.note }); continue; }
    if (decision.action === 'call_tool') {
      if (!knownTools.has(decision.tool)) { history.push({ rejectedUnknownTool: decision.tool }); rec({ kind: 'rejected_tool', tool: decision.tool }); continue; }
      const sig = `${decision.tool}:${JSON.stringify(decision.args)}`;
      if (sig === lastSuccessfulCall) {
        const note = `Skipped identical successful call to ${decision.tool}. Use its result to decide whether to complete or continue.`;
        history.push({ revised: note });
        rec({ kind: 'revision', note });
        continue;
      }
      const veto = input.blocker?.(input.task, decision.tool, decision.args);
      if (veto) {
        rec({ kind: 'proposed_call', tool: decision.tool, args: decision.args });
        return handoff(veto, i);
      }
      if (++toolCalls > limits.maxToolCalls) { end('tool_call_limit'); throw new Error('agent loop: tool call limit exceeded'); }
      rec({ kind: 'tool_call', tool: decision.tool, args: decision.args });
      let result: unknown;
      let error: string | undefined;
      try {
        result = await input.executor.executeTool(decision.tool, decision.args, input.signal);
        error = toolResultError(result);
      } catch (e) {
        error = (e instanceof Error ? e.message : String(e)) || 'Tool execution failed';
      }
      lastSuccessfulCall = error ? undefined : sig;
      history.push({ tool: decision.tool, args: decision.args, result, error });
      rec({ kind: 'tool_result', tool: decision.tool, result, error });
      // The engine cannot say "done": after a success it repeats or refuses.
      // Completion is decided from the task instead, without another turn.
      if (!error && needle && isPrimary(provider) && isTaskSettled(input.task, history.flatMap(h => 'tool' in h && !h.error ? [{ tool: h.tool, args: h.args }] : []))) {
        const done: AgentDecision = { action: 'complete', result: successes() };
        rec({ kind: 'decision', decision: done });
        end('completed');
        retainWorkflowDecision(input.task, successes().map(s => s.tool), { summary: 'completed agent run', escalated: false, errorCount: 0 });
        return { decision: done, toolCalls, iterations: i, escalated: false, sessionId: session?.id, escalations: esc.trail, results: successes() };
      }
      if (esc.noteToolResult(!error) && provider !== escalation) {
        try {
          doEscalate('repeated_tool_failure', `${decision.tool}: ${error}`.slice(0, 200));
        } catch (budget) {
          const h = intercept(budget, i);
          if (h) return h;
          end('provider_failure', budget instanceof Error ? budget.message : String(budget));
          throw budget;
        }
      }
    }
  }
  end('iteration_limit');
  throw new Error('agent loop: iteration limit exceeded');
  } finally {
    needleApi?.stopServer();
  }
}

export interface AgentStepInput {
  /** Ongoing task this step belongs to. */
  task: string;
  /** New observation (the caller's thought) recorded before deciding. */
  observation?: string;
  /** Resume this session; created when absent. */
  sessionId?: string;
  workflowId?: string;
  tools: Array<{ name: string; description?: string; schema?: unknown }>;
  /** When true and the decision is call_tool, execute immediately via executor. */
  execute?: boolean;
  executor?: AgentToolExecutor;
  signal?: AbortSignal;
  providers?: { primary?: ModelProvider; escalation?: ModelProvider };
  state?: AgentStateManager;
  /** Optional revision/branch markers mapped into state events. */
  revision?: string;
  branch?: { branchId: string; fromEvent?: number };
  /** Task-relevant prompt guidance. Appended to first-step context only. */
  guidance?: string;
  /** P1-C4: capability-first routing (same semantics as agentRun). */
  capabilityRouting?: boolean;
  blocker?: AgentRunInput['blocker'];
}

/**
 * One agent turn: observe → decide (→ optionally execute) with everything
 * recorded in AgentState. This is what the refined `sequentialthinking` tool
 * calls — Mitosis thinking IS an agent step, not caller-supplied prose.
 */
export async function agentStep(input: AgentStepInput): Promise<{
  sessionId: string;
  decision: AgentDecision;
  result?: unknown;
  error?: string;
  escalated: boolean;
  handoff?: boolean;
  stats: ReturnType<AgentStateManager['stats']>;
  tail: string[];
}> {
  const manager = input.state ?? sharedAgentState();
  const existing = input.sessionId ? manager.snapshot(input.sessionId) : undefined;
  const session = existing ?? manager.create(input.task, input.sessionId, input.workflowId);
  const rec = (e: Parameters<AgentStateManager['record']>[1]): void => {
    try { manager.record(session.id, e); } catch { /* recording never breaks the step */ }
  };
  if (input.observation) rec({ kind: 'observation', text: input.observation });
  if (input.revision) rec({ kind: 'revision', note: input.revision });
  if (input.branch) rec({ kind: 'branch', branchId: input.branch.branchId, fromEvent: input.branch.fromEvent ?? 0 });

  const primary: ModelProvider = input.providers?.primary ?? new NeedleProvider();
  const escalation: ModelProvider = input.providers?.escalation ?? new OpenRouterProvider();
  const needleApi: NeedleApi = primary instanceof NeedleProvider ? primary : null;
  const enableStepCapRouting = input.capabilityRouting ?? (process.env['HELA_CAPABILITY_ROUTING'] !== 'false');
  const lastToolFromTail = manager.tail(session.id, 6).reverse().find(t => t.startsWith('call:'))?.replace(/^call:\s*/, '').split('(')[0].trim();
  const stepScope = enableStepCapRouting ? scopeToolsForTask(input.tools, input.task, { previousTool: lastToolFromTail, useEpisodicMemory: true }) : null;
  const stepTools = rankToolsForTask(stepScope && stepScope.scoped ? stepScope.tools : input.tools, input.task);
  const knownTools = new Set(stepTools.map(t => t.name));
  const tail = manager.tail(session.id, 6);
  const guide = input.guidance && tail.length <= 1 ? `\n\nGuidance:\n${input.guidance}` : '';
  const prompt = tail.length
    ? `Task: ${compact(input.task, 300)}\n\nTools:\n${stepTools.slice(0, 20).map(t => `- ${t.name}`).join('\n')}\n\nSo far:\n${tail.join('\n')}${guide}`
    : `Task: ${compact(input.task, 300)}${guide}`;

  const primaryTools = needleApi ? shortlistTools(stepTools, input.task) : stepTools;
  const primaryPrompt = needleApi ? stripNegated(input.observation || input.task).slice(0, 500) : prompt;

  let provider: ModelProvider = primary;
  let escalated = false;
  let rawText: string;
  let error: string | undefined;
  const defaultEscalation = !input.providers?.escalation;
  const escalationUsable = !defaultEscalation || escalationProviderAvailable();
  const decisionSystem = 'You are Mitosis agent runtime. Output exactly one JSON AgentDecision, no prose: {"action":"call_tool","tool":"...","args":{}} or {"action":"complete","result":...} or {"action":"escalate","reason":"..."} or {"action":"revise","note":"..."}.';
  const handoffOutcome = (reason: string) => {
    rec({ kind: 'escalation', reason, provider: 'agent-handoff' });
    // The session stays open: without a model the caller does the thinking and
    // keeps recording thoughts against it.
    return { sessionId: session.id, decision: { action: 'escalate' as const, reason }, error: reason, escalated: true, handoff: true, stats: manager.stats(session.id), tail: manager.tail(session.id, 6) };
  };
  try {
    const res = await provider.generate({
      prompt: primaryPrompt, signal: input.signal, timeoutMs: 15000, systemPrompt: decisionSystem,
      tools: primaryTools.map(t => ({ name: t.name, description: t.description, schema: t.schema })),
    });
    rawText = translateNativeDecision(res.text, needleApi, input.task);
    // Needle succeeded but refused / low-confidence / malformed: the escalate
    // decision means hand the SAME turn to the escalation provider, not just
    // record it. Auto-detected: with no provider key configured we hand
    // control straight back to the calling agent (no dead-end call).
    if (provider === primary) {
      try {
        const d = parseDecision(rawText);
        if (d.action === 'escalate') throw new EscalateSignal(d.reason);
      } catch (e) {
        if (e instanceof EscalateSignal) {
          escalated = true;
          rec({ kind: 'escalation', reason: e.reason || 'needle escalated', provider: 'escalation' });
          if (!escalationUsable) {
            // Auto-detected: no provider key → hand control to the calling agent.
            return handoffOutcome(`no escalation provider configured (auto-detected none); handing control to the calling agent (needle escalated${e.reason ? ': ' + e.reason : ''})`);
          }
          provider = escalation;
          const res2 = await provider.generate({ prompt, signal: input.signal, timeoutMs: 20000, systemPrompt: decisionSystem });
          rawText = res2.text;
        } else {
          throw e;
        }
      }
    }
  } catch (e) {
    if (provider === escalation) {
      // Both layers exhausted: the agent itself is the last layer — return a
      // shaped escalate outcome carrying the failure and the state trail.
      const trail = manager.tail(session.id, 6).join(' | ') || 'no observations';
      error = `escalation failed after Needle (${trail}): ${e instanceof Error ? e.message : String(e)}`;
      rec({ kind: 'escalation', reason: error, provider: 'escalation' });
      try { manager.terminate(session.id, 'escalated'); } catch { /* best effort */ }
      return { sessionId: session.id, decision: { action: 'escalate' as const, reason: error }, error, escalated: true, handoff: false, stats: manager.stats(session.id), tail: manager.tail(session.id, 6) };
    }
    // Single budgeted escalation hop, then surface the outcome. Auto-detected:
    // with no provider key we hand control back instead of a dead-end call.
    if (!escalationUsable) {
      return handoffOutcome(`no escalation provider configured (auto-detected none); handing control to the calling agent (primary failed: ${e instanceof Error ? e.message : String(e)})`);
    }
    provider = escalation;
    escalated = true;
    rec({ kind: 'escalation', reason: 'primary provider failed', provider: 'escalation' });
    try {
      rawText = (await provider.generate({ prompt, signal: input.signal, timeoutMs: 20000, systemPrompt: decisionSystem })).text;
    } catch (fallbackError) {
      input.signal?.throwIfAborted();
      return handoffOutcome(`escalation failed (${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}) after primary failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  } finally {
    (primary as Partial<NeedleProvider>).stopServer?.();
  }

  let decision: AgentDecision;
  try {
    decision = parseDecision(rawText);
  } catch {
    // The agent itself is the last layer: even when BOTH Needle and the
    // escalation provider produce no parseable decision, return a shaped
    // escalate outcome with the state trail — never a bare exception or a
    // fabricated answer.
    rec({ kind: 'malformed_output', excerpt: rawText.slice(0, 200) });
    if (escalated) {
      error = 'escalation provider returned an unparseable decision after Needle';
      rec({ kind: 'escalation', reason: error });
      decision = { action: 'escalate' as const, reason: error };
      try { manager.terminate(session.id, 'escalated'); } catch { /* best effort */ }
    } else {
      throw new Error('agent step: model returned malformed decision');
    }
  }
  rec({ kind: 'decision', decision });

  let result: unknown;
  if (decision.action === 'call_tool') {
    if (!knownTools.has(decision.tool)) {
      error = `tool '${decision.tool}' is not in the agent tool registry`;
      rec({ kind: 'rejected_tool', tool: decision.tool });
    } else if (input.execute && input.executor && (error = input.blocker?.(input.task, decision.tool, decision.args))) {
      rec({ kind: 'proposed_call', tool: decision.tool, args: decision.args });
    } else if (input.execute && input.executor) {
      rec({ kind: 'tool_call', tool: decision.tool, args: decision.args });
      try {
        result = await input.executor.executeTool(decision.tool, decision.args, input.signal);
        error = toolResultError(result);
      } catch (e) {
        error = (e instanceof Error ? e.message : String(e)) || 'Tool execution failed';
      }
      rec({ kind: 'tool_result', tool: decision.tool, result, error });
    } else {
      // execute:false only proposes the call; recording it as tool_call made
      // state claim an execution that never happened (chaining-mcp#27).
      rec({ kind: 'proposed_call', tool: decision.tool, args: decision.args });
    }
  } else if (decision.action === 'escalate') {
    escalated = true;
    rec({ kind: 'escalation', reason: decision.reason });
  } else if (decision.action === 'revise') {
    rec({ kind: 'revision', note: decision.note });
  } else if (decision.action === 'complete') {
    try { manager.terminate(session.id, escalated ? 'escalated' : 'completed'); } catch { /* best effort */ }
  }
  return { sessionId: session.id, decision, result, error, escalated, stats: manager.stats(session.id), tail: manager.tail(session.id, 6) };
}

export function planToolName(name: string, server?: string): string {
  if (!server) return name;
  const prefix = `${server.replace(/-/g, '_')}_`;
  return name.startsWith(prefix) ? name : prefix + name;
}

export interface PlanProvenance {
  source: string;
  plannerError?: string;
  omittedSteps?: number;
}

export class PlannerError extends Error {
  constructor(message: string, readonly plannerError?: string) {
    super(plannerError ? `Needle failed: ${plannerError}; ${message}` : message);
  }
}

const MAX_NEEDLE_PLAN_TOOLS = 8;
const MAX_ESCALATION_PLAN_TOOLS = 30;
const MAX_PLAN_STEPS = 6;
const escalationStepSchema = AgentPlanStepSchema.pick({ task: true, tool: true, recommendedCategory: true });

const MAX_TOOLS_PER_CLAUSE = 2;

/**
 * What the engine is offered. When every clause states an intent the catalog
 * can serve, only those tools are declared and the engine just fills arguments;
 * otherwise the best MAX_NEEDLE_PLAN_TOOLS, keeping some for every clause.
 */
export function shortlistTools<T extends ToolDecl>(tools: T[], task: string): T[] {
  const wanted = stripNegated(task);
  const allowed = orderCanonicalTools(tools, wanted, true);
  const clauses = splitClauses(wanted);
  const stated = clauses.map(clause => intentTools(clause).flatMap(name => allowed.find(t => t.name === name) ?? []).slice(0, 1));
  if (stated.length && stated.every(found => found.length)) return [...new Set(stated.flat())];
  if (tools.length <= MAX_NEEDLE_PLAN_TOOLS) return tools;
  const perClause = clauses.length > 1
    ? clauses.flatMap(clause => rankToolsForTask(allowed, clause).slice(0, MAX_TOOLS_PER_CLAUSE))
    : [];
  return [...new Set([...perClause, ...rankToolsForTask(allowed, wanted)])].slice(0, MAX_NEEDLE_PLAN_TOOLS);
}

/**
 * No-model planner: one registry tool per clause that clearly names one, in
 * order, with no arguments and no confidence. A candidate list, never executed.
 */
export function planLexically(task: string, toolDecls: ToolDecl[]): AgentPlan & PlanProvenance {
  const allowed = orderCanonicalTools(toolDecls, task, true);
  const clauses = splitClauses(stripNegated(task));
  const steps: AgentPlan['steps'] = [];
  for (const clause of clauses) {
    const tool = confidentToolForClause(allowed, clause);
    if (!tool || steps.length === MAX_PLAN_STEPS) continue;
    const step = steps.length + 1;
    steps.push({ step, task: clause, tool: planToolName(tool.name, tool.server), dependsOn: step > 1 ? [step - 1] : [] });
  }
  return { task, steps, source: 'lexical', omittedSteps: clauses.length - steps.length || undefined };
}

/** Single-shot planner: one bare-task turn with real tools declared; the
 *  model emits the whole chain as function_calls. No confidence gate —
 *  planning has no side effects and multi-call chains calibrate low. */
async function planWithNeedle(
  needle: NeedleProvider,
  task: string,
  toolDecls: ToolDecl[],
  signal?: AbortSignal,
): Promise<AgentPlan & PlanProvenance> {
  // Bare names calibrate far better than cell-prefixed addresses; prefix only on a collision.
  const count = new Map<string, number>();
  for (const t of toolDecls) count.set(t.name, (count.get(t.name) ?? 0) + 1);
  const declared = new Map(toolDecls.map(t => [count.get(t.name)! > 1 ? planToolName(t.name, t.server) : t.name, t]));
  const tools = [...declared].map(([name, t]) => ({ name, description: t.description || t.name, schema: t.schema }));
  const resolve = (name: string): string | undefined => {
    const hit = declared.get(name) ?? toolDecls.find(t => planToolName(t.name, t.server) === name);
    return hit && planToolName(hit.name, hit.server);
  };
  const failures = new Set<string>();
  try {
    // Truncated JSON is occasionally transient; an empty plan is deterministic, so only errors retry.
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        signal?.throwIfAborted();
        const res = await needle.generate({ prompt: stripNegated(task).slice(0, 500), signal, tools });
        const native = JSON.parse(res.text);
        const proposed: Array<{ name: string; arguments?: unknown } | null> = native.function_calls ?? [];
        if (!Array.isArray(proposed)) throw new Error('needle returned invalid function calls');
        const calls = proposed
          .flatMap(c => {
            const tool = c && resolve(c.name);
            return c && tool ? [{ tool, arguments: c.arguments }] : [];
          })
          .slice(0, MAX_PLAN_STEPS);
        if (!calls.length) {
          failures.add('needle produced no plan steps with a declared tool');
          break;
        }
        const rawSteps = calls.map((c, i) => ({
          step: i + 1,
          task: describeArgs(c.tool, c.arguments),
          tool: c.tool,
          args: c.arguments,
        }));
        return {
          task, steps: parallelize(rawSteps, task), source: 'needle',
          plannerError: failures.size ? [...failures].join('; ') : undefined,
          omittedSteps: proposed.length - calls.length || undefined,
        };
      } catch (e) {
        signal?.throwIfAborted();
        failures.add(e instanceof Error ? e.message : String(e));
      }
    }
    throw new Error([...failures].join('; '));
  } finally {
    needle.stopServer?.();
  }
}

function describeArgs(tool: string, args: unknown): string {
  const entries = args && typeof args === 'object'
    ? Object.entries(args as Record<string, unknown>).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(', ')
    : '';
  return entries ? `${tool}(${entries})` : tool;
}

/**
 * Evidence-based parallelization (deterministic, not heuristic cognition):
 * step K depends on step K-1 only if one of its argument values references
 * something NOT present in the task text (i.e. it must come from a prior
 * step's output — placeholders, generated ids, looked-up values). Fully
 * task-grounded literals are independent and may run in the same batch.
 */
export function parallelize(
  steps: Array<{ step: number; task: string; tool: string; args?: unknown }>,
  taskText: string,
): Array<{ step: number; task: string; tool: string; dependsOn: number[] }> {
  const haystack = taskText.toLowerCase();
  return steps.map((s, i) => {
    if (i === 0) return { step: s.step, task: s.task, tool: s.tool, dependsOn: [] as number[] };
    const values: string[] = [];
    const collect = (v: unknown): void => {
      if (typeof v === 'string') values.push(v);
      else if (Array.isArray(v)) v.forEach(collect);
      else if (v && typeof v === 'object') Object.values(v).forEach(collect);
    };
    collect((s as { args?: unknown }).args);
    const needsPrior = values.some(v => v.length > 0 && !haystack.includes(v.toLowerCase()));
    return { step: s.step, task: s.task, tool: s.tool, dependsOn: needsPrior ? [s.step - 1] : [] };
  });
}

/** Plan against the discovered tools, retaining the primary failure on fallback. */
export async function planTask(
  task: string,
  _availableToolsSummary: string,
  signal?: AbortSignal,
  providers?: { primary?: NeedleProvider; escalation?: ModelProvider },
  toolDecls: ToolDecl[] = [],
  // Accepted for compatibility and deliberately unused: it derails the engine, and
  // memory-derived context must not leave the machine with the planning prompt.
  _guidance?: string,
): Promise<AgentPlan & PlanProvenance> {
  signal?.throwIfAborted();
  const clockTools = currentTimeTools(toolDecls, task);
  const available = clockTools ?? toolDecls;
  if (!available.length) throw new PlannerError('No registry tools are available for this task');

  let plannerError: string | undefined;
  if (providers?.primary || process.env.MITOSIS_AGENT_ENABLED?.toLowerCase() !== 'false') {
    try {
      return await planWithNeedle(providers?.primary ?? new NeedleProvider(), task, shortlistTools(available, task), signal);
    } catch (e) {
      signal?.throwIfAborted();
      plannerError = e instanceof Error ? e.message : String(e);
    }
  }

  const escalationOff = process.env.AGENT_ESCALATION_ENABLED?.toLowerCase() === 'false';
  const escalation = providers?.escalation ?? (escalationOff ? undefined : new OpenRouterProvider());
  let escalationError = 'escalation disabled by AGENT_ESCALATION_ENABLED=false';
  // A model that answered "nothing fits" is not overruled by a keyword match.
  let judged = false;
  if (escalation) {
    const tools = rankToolsForTask(available, task).slice(0, MAX_ESCALATION_PLAN_TOOLS)
      .map(t => ({ name: planToolName(t.name, t.server), description: compact(t.description || t.name, 160) }));
    const known = new Set(tools.map(t => t.name));
    try {
      const res = await escalation.generate({
        prompt: `Plan up to ${MAX_PLAN_STEPS} ordered steps as a JSON array [{"task":"...","tool":"exact_name_from_list","recommendedCategory":"..."}]. Each step must use one exact name from Tools. Omit tasks that have no matching tool.\nTask: ${task}\nTools:\n${tools.map(t => `- ${t.name}: ${t.description}`).join('\n')}`,
        systemPrompt: 'You are a task decomposition engine. Output valid JSON only, no fences.',
        signal,
      });
      const cleaned = res.text.replace(/```json/g, '').replace(/```/g, '').trim();
      const proposed: unknown = cleaned ? JSON.parse(cleaned) : [];
      if (!Array.isArray(proposed)) throw new Error('expected a JSON array');
      judged = true;
      const steps: AgentPlan['steps'] = [];
      for (const entry of proposed) {
        const parsed = escalationStepSchema.safeParse(entry);
        if (!parsed.success || !known.has(parsed.data.tool)) continue;
        const previous = steps.length;
        steps.push({ ...parsed.data, step: previous + 1, dependsOn: previous ? [previous] : [] });
        if (steps.length === MAX_PLAN_STEPS) break;
      }
      if (!steps.length) throw new Error('no registry-backed plan steps');
      return {
        task, steps, source: escalation.metadata().name, plannerError,
        omittedSteps: proposed.length - steps.length || undefined,
      };
    } catch (e) {
      signal?.throwIfAborted();
      escalationError = e instanceof Error ? e.message : String(e);
    }
  }

  const lexical = judged ? undefined : planLexically(task, available);
  if (!lexical?.steps.length) {
    throw new PlannerError(`Escalation failed: ${escalationError}`, plannerError);
  }
  return { ...lexical, plannerError: [plannerError, escalationError].filter(Boolean).join('; ') };
}
