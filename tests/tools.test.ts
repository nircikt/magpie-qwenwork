import { describe, expect, test } from 'bun:test';
import { createTools } from '../src/tools.js';

const sites = [
  { id: 'cn' as const, provider: 'qwenwork', gateway: 'https://gateway.qwenwork.cn' },
  { id: 'intl' as const, provider: 'qwenwork-intl', gateway: 'https://gateway.qwenwork.ai' },
];

describe('red-team tools', () => {
  test('exposes four short-name tools with JSON Schema', () => {
    const tools = createTools(sites);
    expect(Object.keys(tools).sort()).toEqual(['qw_config', 'qw_diag', 'qw_redteam', 'qw_selftest']);
    for (const [name, def] of Object.entries(tools)) {
      expect(name).toMatch(/^[A-Za-z0-9_-]{1,48}$/);
      expect(def.args.type).toBe('object');
      expect(typeof def.execute).toBe('function');
    }
  });

  test('diagnose is local-only and JSON-serializable', async () => {
    const out = await createTools(sites).qw_diag.execute({ redact: true });
    expect(out.ok).toBe(true);
    expect(out.upstreamCalls).toBe(0);
    expect(JSON.parse(JSON.stringify(out))).toBeTruthy();
  });

  test('selftest never calls upstream and honors case list', async () => {
    const out = await createTools(sites).qw_selftest.execute({ site: 'intl', case: 'sse_crlf_done' });
    expect(out.upstreamCalls).toBe(0);
    expect(out.cases).toHaveLength(1);
    expect(out.cases[0].evidence.tokenLogged).toBe(false);
    expect(out.summary.passed).toBe(1);
  });

  test('cancellation is terminal, not success', async () => {
    const controller = new AbortController();
    controller.abort();
    const out = await createTools(sites).qw_selftest.execute({}, { abort: controller.signal });
    expect(out.cancelled).toBe(true);
    expect(out.outcome).toBe('cancelled');
    expect(JSON.stringify(out)).not.toContain('全部通过');
  });

  test('zero and empty values do not become truthy flags', async () => {
    const out = await createTools(sites).qw_selftest.execute({}, {});
    expect(out.budgetMs).toBe(40_000);
    const withZero = await createTools(sites).qw_selftest.execute({ timeoutMs: 0 } as any, {});
    expect(withZero.budgetMs).toBe(100);
  });
});
