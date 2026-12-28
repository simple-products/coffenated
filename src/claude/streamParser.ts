import {
  countedTokens,
  type AgentCallResult,
  type InitInfo,
  type PlanUsageSample,
  type TokenUsage,
  type ToolCallRecord,
} from '../types.js';

type Json = Record<string, unknown>;
export type StreamResult = Omit<AgentCallResult, 'durationMs' | 'stderr'> & { resultSeen: boolean };

const LIMIT_TEXT = /usage limit|rate limit|429/i;
const WINDOWS = ['five_hour', 'seven_day'] as const;

function isObj(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

function toUsage(raw: unknown): TokenUsage {
  const u = isObj(raw) ? raw : {};
  return {
    input: num(u.input_tokens),
    output: num(u.output_tokens),
    cacheCreation: num(u.cache_creation_input_tokens),
    cacheRead: num(u.cache_read_input_tokens),
  };
}

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((c) => (isObj(c) && typeof c.text === 'string' ? c.text : typeof c === 'string' ? c : ''))
    .filter((s) => s !== '')
    .join('\n');
}

const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

function toInitInfo(ev: Json): InitInfo {
  const plugins = Array.isArray(ev.plugins)
    ? ev.plugins.map((p) => (isObj(p) ? str(p.name) : str(p))).filter((n): n is string => n !== null)
    : [];
  return {
    tools: strList(ev.tools),
    plugins,
    permissionMode: str(ev.permissionMode),
    apiSource: str(ev.apiKeySource),
    claudeCodeVersion: str(ev.claude_code_version),
    memoryPaths: ev.memory_paths !== undefined && ev.memory_paths !== null,
  };
}

/** Non-null when the CLI authenticated by something other than the subscription login. */
export function authViolation(init: InitInfo | null): string | null {
  if (!init || init.apiSource === null || init.apiSource === 'none') return null;
  return `auth: apiKeySource=${init.apiSource} (subscription required)`;
}

/**
 * Plugins allowed to load in an agent call. `cc-plugin-sec-default` and `cc-plugin-privacy` (new in CLI 2.1.317)
 * are Claude Code's organisation plugins: enabled by policy for Team/Enterprise accounts, they cannot be switched
 * off from flag settings (verified against CLI 2.1.312 and 2.1.317) and add no skills or commands of their own.
 */
export const ALLOWED_AGENT_PLUGINS: readonly string[] = ['cc-plugin-sec-default', 'cc-plugin-privacy'];

/**
 * Non-null when the call loaded the owner's interactive setup (spec call 16): auto-memory (`memory_paths` in
 * the init event) or any plugin outside ALLOWED_AGENT_PLUGINS. CLAUDE.md loading is not visible in init; it is
 * prevented by CLAUDE_CODE_DISABLE_CLAUDE_MDS (see AGENT_ISOLATION_ENV).
 */
export function isolationViolation(init: InitInfo | null): string | null {
  if (!init) return null;
  const parts: string[] = [];
  if (init.memoryPaths) parts.push('auto-memory loaded');
  const plugins = init.plugins.filter((p) => !ALLOWED_AGENT_PLUGINS.includes(p));
  if (plugins.length > 0) parts.push(`plugins loaded: ${plugins.join(', ')}`);
  return parts.length > 0 ? parts.join('; ') : null;
}

/** Incrementally folds claude `--output-format stream-json` lines into an AgentCallResult. */
export class StreamAccumulator {
  private parseErrors = 0;
  private sessionId: string | null = null;
  private model: string | null = null;
  private readonly textParts: string[] = [];
  private readonly toolCalls: ToolCallRecord[] = [];
  private readonly usageByMessage = new Map<string, TokenUsage>();
  private anonCount = 0;
  private readonly windows = new Map<PlanUsageSample['window'], PlanUsageSample>();
  private rateLimited = false;
  private limitResetsAt: number | null = null;
  private init: InitInfo | null = null;
  private result: Json | null = null;

  /** Never throws; unparseable lines increment parseErrors. */
  push(line: string): void {
    if (line.trim() === '') return;
    let ev: unknown;
    try {
      ev = JSON.parse(line);
    } catch {
      this.parseErrors++;
      return;
    }
    if (!isObj(ev)) {
      this.parseErrors++;
      return;
    }
    try {
      this.handle(ev);
    } catch {
      this.parseErrors++;
    }
  }

  private handle(ev: Json): void {
    this.sessionId = str(ev.session_id) ?? this.sessionId;
    switch (ev.type) {
      case 'system':
        this.model = str(ev.model) ?? this.model;
        if (ev.subtype === 'init') this.init = toInitInfo(ev);
        break;
      case 'assistant':
        this.onAssistant(ev);
        break;
      case 'user':
        this.onUser(ev);
        break;
      case 'rate_limit_event':
        this.onRateLimit(ev);
        break;
      case 'result':
        this.result = ev;
        break;
      default:
        break;
    }
  }

  private onAssistant(ev: Json): void {
    const msg = ev.message;
    if (!isObj(msg)) return;
    this.model = str(msg.model) ?? this.model;
    // Events repeat the same message.id once per content block: last usage per id wins.
    const id = str(msg.id) ?? `anon-${this.anonCount++}`;
    if (isObj(msg.usage)) this.usageByMessage.set(id, toUsage(msg.usage));
    if (!Array.isArray(msg.content)) return;
    for (const block of msg.content) {
      if (!isObj(block)) continue;
      if (block.type === 'text' && typeof block.text === 'string') this.textParts.push(block.text);
      if (block.type === 'tool_use') {
        this.toolCalls.push({
          toolUseId: str(block.id) ?? '',
          name: str(block.name) ?? '',
          input: block.input,
          output: '',
          isError: false,
        });
      }
    }
  }

  private onUser(ev: Json): void {
    const msg = ev.message;
    if (!isObj(msg) || !Array.isArray(msg.content)) return;
    for (const block of msg.content) {
      if (!isObj(block) || block.type !== 'tool_result') continue;
      const call = this.toolCalls.find((c) => c.toolUseId === block.tool_use_id);
      if (!call) continue;
      call.output = toolResultText(block.content);
      call.isError = block.is_error === true;
    }
  }

  private onRateLimit(ev: Json): void {
    const info = ev.rate_limit_info;
    if (!isObj(info)) return;
    // overageStatus / isUsingOverage are deliberately ignored.
    if (info.status === 'rejected') {
      this.rateLimited = true;
      const at = num(info.resetsAt);
      if (at > 0) this.limitResetsAt = Math.max(this.limitResetsAt ?? 0, at);
    }
    const wins = isObj(info.unifiedWindows) ? info.unifiedWindows : {};
    for (const [name, w] of Object.entries(wins)) {
      if (!isObj(w)) continue;
      if (w.status === 'rejected') this.rateLimited = true;
      const window = WINDOWS.find((x) => x === name);
      if (!window) continue;
      this.windows.set(window, {
        window,
        utilization: num(w.utilization),
        status: str(w.status) ?? 'unknown',
        resetsAt: num(w.resetsAt),
      });
    }
  }

  private fallbackUsage(): TokenUsage {
    const total: TokenUsage = { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 };
    for (const u of this.usageByMessage.values()) {
      total.input += u.input;
      total.output += u.output;
      total.cacheCreation += u.cacheCreation;
      total.cacheRead += u.cacheRead;
    }
    return total;
  }

  /** input + output + cache_creation across unique assistant messages so far. */
  countedTokensSoFar(): number {
    return countedTokens(this.fallbackUsage());
  }

  isUsageLimited(): boolean {
    if (this.rateLimited) return true;
    const r = this.result;
    if (!r || r.is_error !== true) return false;
    const text = [str(r.result), str(r.api_error_status), typeof r.api_error_status === 'number' ? String(r.api_error_status) : null];
    return text.some((t) => t !== null && LIMIT_TEXT.test(t));
  }

  private status(): AgentCallResult['status'] {
    if (authViolation(this.init)) return 'error';
    if (this.isUsageLimited()) return 'usage_limited';
    const r = this.result;
    if (!r) return 'error';
    if (r.subtype === 'success' && r.is_error !== true) return 'ok';
    if (r.subtype === 'error_max_turns') return 'max_turns';
    return 'error';
  }

  finish(): StreamResult {
    const r = this.result;
    const resultText = r ? str(r.result) : null;
    return {
      status: this.status(),
      text: resultText ?? this.textParts.join('\n'),
      toolCalls: this.toolCalls.map((c) => ({ ...c })),
      usage: r && isObj(r.usage) ? toUsage(r.usage) : this.fallbackUsage(),
      costUsd: r && typeof r.total_cost_usd === 'number' ? r.total_cost_usd : null,
      numTurns: r ? num(r.num_turns) : 0,
      sessionId: this.sessionId,
      model: this.model,
      planUsage: WINDOWS.flatMap((w) => this.windows.get(w) ?? []),
      limitResetsAt: this.limitResetsAt,
      init: this.init,
      parseErrors: this.parseErrors,
      resultSeen: r !== null,
    };
  }
}
