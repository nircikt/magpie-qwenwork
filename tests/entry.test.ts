import { describe, expect, test } from 'bun:test';

const entryUrl = new URL('../index.ts', import.meta.url).href;

describe('plugin entry contract', () => {
  test('exports two provider factories and internal helpers only', async () => {
    const mod = await import(entryUrl);
    expect(Object.keys(mod).sort()).toEqual(['QwenWorkAuthPlugin', 'QwenWorkIntlAuthPlugin', '_internal']);
  });

  test('factories register independent provider ids and both providers', async () => {
    const mod = await import(entryUrl);
    const fakeInput = { client: {}, directory: process.cwd() };
    const cn = await mod.QwenWorkAuthPlugin(fakeInput, {});
    const intl = await mod.QwenWorkIntlAuthPlugin(fakeInput, {});
    expect(cn.auth.provider).toBe('qwenwork');
    expect(intl.auth.provider).toBe('qwenwork-intl');
    expect(cn.tool).toBeUndefined();
    expect(intl.tool).toBeUndefined();
    expect(Object.keys(mod._internal).sort()).toEqual(['createSitePlugin', 'sites']);
    const cfg: any = {};
    await cn.config(cfg);
    await intl.config(cfg);
    expect(Object.keys(cfg.provider).sort()).toEqual(['qwenwork', 'qwenwork-intl']);
  });
});
