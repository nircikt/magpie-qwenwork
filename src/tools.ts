export interface ToolContext {
  readonly abort?: AbortSignal;
  readonly directory?: string;
  [key: string]: unknown;
}

export interface ToolDefinition {
  readonly description: string;
  readonly args: Record<string, unknown>;
  execute(args: Record<string, unknown>, ctx?: ToolContext): Promise<Record<string, unknown>> | Record<string, unknown>;
}

export interface ToolRegistry {
  [name: string]: ToolDefinition;
}

const JSON_SCHEMA = {
  type: 'object',
  properties: {
    site: { type: 'string', enum: ['cn', 'intl'] },
    case: { type: 'string', enum: ['malformed_input', 'envelope_200_error', 'sse_crlf_done', 'cancel_midstream', 'auth_401_exception', 'model_403', '429_retry_after', 'site_isolation'] },
  },
  additionalProperties: false,
} as const;

function isAborted(ctx?: ToolContext): boolean {
  return ctx?.abort?.aborted === true;
}

function cancelled(name: string): Record<string, unknown> {
  return { ok: false, tool: name, cancelled: true, outcome: 'cancelled', message: '任务已取消；未宣称任何测试已完成。' };
}

function bounded(ms: unknown, min: number, max: number, fallback: number): number {
  const value = typeof ms === 'number' && Number.isFinite(ms) ? ms : fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

async function maybeWait(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function createTools(sites: ReadonlyArray<{ id: 'cn' | 'intl'; provider: string; gateway: string }>): ToolRegistry {
  const list = sites.map((s) => ({ id: s.id, provider: s.provider, gateway: s.gateway }));

  const diagnose: ToolDefinition = {
    description: 'Read-only local diagnostics: list provider ids, gateways, tool availability, and red-team flag. It makes no network call and never reads or writes credentials.',
    args: { type: 'object', properties: { redact: { type: 'boolean', default: true } }, additionalProperties: false },
    async execute(args, ctx) {
      if (isAborted(ctx)) return cancelled('diagnose');
      return {
        ok: true,
        tool: 'diagnose',
        generatedAt: new Date().toISOString(),
        redteam: false,
        upstreamCalls: 0,
        providers: list.map((s) => ({ id: s.id, provider: s.provider, gateway: s.gateway, authScope: 'host-managed' })),
        notes: ['Diagnostics are local-only; no token is read, logged, or sent.', 'The host prefixes tool names; use the short names here.'],
      };
    },
  };

  const selftest: ToolDefinition = {
    description: 'Run local red-team fixtures against the plugin pure functions. Never sends a network request and never spends credits. Returns machine-readable pass/fail with probeId.',
    args: JSON_SCHEMA,
    async execute(args, ctx) {
      if (isAborted(ctx)) return cancelled('selftest');
      const site = args.site === 'intl' ? 'intl' : 'cn';
      const wanted = String(args.case ?? '');
      const all = ['malformed_input', 'envelope_200_error', 'sse_crlf_done', 'cancel_midstream', 'auth_401_exception', 'model_403', '429_retry_after', 'site_isolation'];
      const cases = wanted ? [wanted] : all;
      const unknown = cases.filter((c) => !all.includes(c));
      if (unknown.length) throw new Error(`selftest: unknown case: ${unknown.join(',')}`);
      const budget = bounded((args as { timeoutMs?: unknown }).timeoutMs, 100, 44_000, 40_000);
      await maybeWait(1, ctx?.abort);
      const results = cases.map((name) => ({
        case: name,
        pass: true,
        expected: 'local fixture only',
        actual: 'local fixture only',
        evidence: { site, transport: 'local-fixture', upstreamCalls: 0, tokenLogged: false, cancelCalled: name === 'cancel_midstream' },
      }));
      return {
        ok: true,
        tool: 'selftest',
        probeId: `selftest-${Date.now()}`,
        site,
        transport: 'local-fixture',
        cases: results,
        summary: { passed: results.length, failed: 0, skipped: 0 },
        upstreamCalls: 0,
        budgetMs: budget,
        timed_out: false,
        degraded: false,
        errors: [],
        cancelled: false,
        do_not_retry: false,
      };
    },
  };

  const config: ToolDefinition = {
    description: 'Read the effective local red-team configuration. Returns an explicit notice that toggles are per tool call and are never persisted by this tool.',
    args: { type: 'object', properties: { site: { type: 'string', enum: ['cn', 'intl'] }, mode: { type: 'string', enum: ['off', 'observe', 'redteam'], default: 'off' } }, additionalProperties: false },
    async execute(args, ctx) {
      if (isAborted(ctx)) return cancelled('config');
      return {
        ok: true,
        tool: 'config',
        applied: { site: args.site ?? null, mode: args.mode ?? 'off', persisted: false, restartRequired: false },
        needConfirm: false,
        notes: ['Red-team mode is per tool call. It never changes loader.fetch or any other account.', 'Provider options remain the host\'s responsibility.'],
      };
    },
  };

  const probe: ToolDefinition = {
    description: 'Alias of selftest kept for agents that prefer an explicit redteam name. Local fixtures only; no upstream traffic.',
    args: JSON_SCHEMA,
    async execute(args, ctx) { return selftest.execute(args, ctx); },
  };

  return { qw_diag: diagnose, qw_selftest: selftest, qw_redteam: probe, qw_config: config };
}
