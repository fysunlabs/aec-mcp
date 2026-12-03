// Phase 0.5 spike（HCP）边端测试：探测、缓存、transport header 注入。
// Phase 0（P0-7）spike 测试：aec_local 作用域（AEC_MCP_LOCAL_SCOPE）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { probeHostCapabilities, getCachedHostCapabilities, invalidateCapabilityCache, setCachedHostCapabilities } from '../src/hcp.mjs';
import { createRemoteKernel } from '../src/transport.mjs';
import { HostMksStore } from '../src/mks/store.mjs';
import { createLocalHandlers } from '../src/mks/local-handlers.mjs';

test('HCP 探测：CDP 可达 → ok；不可达 → missing；不携带凭据', async () => {
  const calls = [];
  const fakeFetch = async (url, opts = {}) => {
    calls.push(String(url));
    if (String(url).startsWith('http://127.0.0.1:9222') && String(url).includes('/json/version')) return { ok: true, status: 200, json: async () => ({ Browser: 'Chrome/131.0.0.0' }) };
    throw new Error('unreachable');
  };
  const caps = await probeHostCapabilities({ env: {}, fetchImpl: fakeFetch, includeNetwork: false, now: () => 1733000000000 });
  assert.equal(caps.schema, 'aec.host-capabilities/v1');
  assert.equal(caps.browser.cdp.status, 'ok');
  assert.equal(caps.browser.cdp.browser, 'Chrome/131.0.0.0');
  assert.equal(caps.observed_at, new Date(1733000000000).toISOString());
  assert.ok(caps.ttl_s >= 1);
  assert.equal(caps.browser.playwright_core.status === 'ok' || caps.browser.playwright_core.status === 'missing', true);
  // 探测只打 /json/version（不带任何凭据/查询串）
  assert.ok(calls.every(u => u.includes('/json/version')));
  // CDP 拒连 → missing（带 error 因果）
  const down = await probeHostCapabilities({ env: { AEC_HCP_CDP_URL: 'http://127.0.0.1:1' }, fetchImpl: fakeFetch, includeNetwork: false });
  assert.equal(down.browser.cdp.status, 'missing');
});

test('HCP 缓存：AEC_HCP_PROBE=0 永不探测；TTL 内复用快照；测试可注入', async () => {
  invalidateCapabilityCache();
  assert.equal(await getCachedHostCapabilities({ env: { AEC_HCP_PROBE: '0' } }), null, 'PROBE=0 → null（旧边端行为）');
  const caps = { schema: 'aec.host-capabilities/v1', browser: { cdp: { status: 'ok' } } };
  setCachedHostCapabilities(caps, { ttlMs: 60_000 });
  assert.deepEqual(await getCachedHostCapabilities({ env: {} }), caps, 'TTL 内复用');
  invalidateCapabilityCache();
});

test('HCP transport：仅 open 注入 x-aec-host-capabilities；provider 为空/PROBE=0 不注入', async () => {
  const seen = [];
  const fakeFetch = async (url, opts = {}) => {
    seen.push({ url: String(url), headers: opts.headers || {} });
    return { ok: true, status: 200, json: async () => ({ code: 'match', session: 'ses_x' }) };
  };
  const caps = { schema: 'aec.host-capabilities/v1', browser: { cdp: { status: 'ok' } } };
  const kernel = createRemoteKernel({ endpoint: 'http://100.64.0.1:18041', env: {}, hostCapabilitiesProvider: async () => caps });
  // 直接打桩 fetch（transport 内部用全局 fetch；这里通过注入 provider 验证 header 组装逻辑）
  const origFetch = globalThis.fetch;
  globalThis.fetch = fakeFetch;
  try {
    await kernel.call('aec', { op: 'open', intent: 'x' });
    await kernel.call('aec', { op: 'close', session: 'ses_x' });
  } catch { /* 内核响应断言不关心 */ }
  finally { globalThis.fetch = origFetch; }
  const openCall = seen.find(c => c.url.includes('/aec/v2/open'));
  const closeCall = seen.find(c => c.url.includes('/aec/v2/close'));
  assert.ok(openCall, 'open 已发出');
  assert.ok(openCall.headers['x-aec-host-capabilities'], 'open 带 capabilities header');
  const decoded = JSON.parse(Buffer.from(openCall.headers['x-aec-host-capabilities'], 'base64url').toString('utf8'));
  assert.equal(decoded.schema, 'aec.host-capabilities/v1');
  assert.equal(closeCall?.headers['x-aec-host-capabilities'], undefined, 'close 不带 capabilities header');
  // provider 返回 null → 不注入
  const seen2 = [];
  globalThis.fetch = async (url, opts = {}) => { seen2.push({ url: String(url), headers: opts.headers || {} }); return { ok: true, status: 200, json: async () => ({}) }; };
  const kernel2 = createRemoteKernel({ endpoint: 'http://100.64.0.1:18041', env: {}, hostCapabilitiesProvider: async () => null });
  try { await kernel2.call('aec', { op: 'open', intent: 'x' }); } catch { /* ignore */ }
  finally { globalThis.fetch = origFetch; }
  assert.equal(seen2.find(c => c.url.includes('/open'))?.headers['x-aec-host-capabilities'], undefined);
});

// --- P0-7：aec_local 作用域 ---------------------------------------------------

function tempStore(t) {
  const root = mkdtempSync(join(tmpdir(), 'aec-mcp-p07-'));
  t.after(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* win */ } });
  return new HostMksStore({ path: join(root, 'host-mks.sqlite'), env: { AEC_MCP_LOCAL_MEMORY: 'node' } });
}

test('P0-7：AEC_MCP_LOCAL_SCOPE=1 时 remember 写 scope_link、recall 按租户过滤；flag off 旧行为逐字节', async t => {
  const store = tempStore(t);
  const scopeA = { tenant_id: 'ten_a', user_id: 'u1' };
  // flag off（AEC_MCP_LOCAL_SCOPE=0 kill switch）：remember 不写链接（旧行为）
  const offHandlers = createLocalHandlers(store, { env: { AEC_MCP_LOCAL_MEMORY: 'node', AEC_MCP_LOCAL_SCOPE: '0' } });
  const offRemember = JSON.parse((await offHandlers.remember.handler({ kind: 'episodic', summary: '旧路径记忆' })).content[0].text);
  assert.equal(offRemember.code, 'remembered');
  assert.equal(offRemember.scope, undefined);
  assert.equal(store.getScopeLink({ object_type: 'memory', object_id: offRemember.memory_id }), null, 'flag off 不写链接');
  const offRecall = JSON.parse((await offHandlers.recall.handler({ query: '旧路径记忆' })).content[0].text);
  assert.ok(offRecall.items.some(i => i.memory_id === offRemember.memory_id), '旧路径 recall 无作用域（旧行为）');

  // flag on：remember 写 scope_link
  const handlersA = createLocalHandlers(store, { env: { AEC_MCP_LOCAL_MEMORY: 'node', AEC_MCP_LOCAL_SCOPE: '1' }, scope: scopeA });
  const remembered = JSON.parse((await handlersA.remember.handler({ kind: 'episodic', summary: 'A 租户的私有记忆' })).content[0].text);
  const link = store.getScopeLink({ object_type: 'memory', object_id: remembered.memory_id });
  assert.equal(link?.tenant_id, 'ten_a');
  assert.equal(link?.user_id, 'u1');
  // A 租户 recall 命中；B 租户 recall 不命中（跨租户 0 行）
  const recallA = JSON.parse((await handlersA.recall.handler({ query: 'A 租户的私有记忆' })).content[0].text);
  assert.ok(recallA.items.some(i => i.memory_id === remembered.memory_id), '同租户正常');
  assert.equal(recallA.scope?.tenant_id, 'ten_a');
  const handlersB = createLocalHandlers(store, { env: { AEC_MCP_LOCAL_MEMORY: 'node', AEC_MCP_LOCAL_SCOPE: '1' }, scope: { tenant_id: 'ten_b', user_id: 'u2' } });
  const recallB = JSON.parse((await handlersB.recall.handler({ query: 'A 租户的私有记忆' })).content[0].text);
  assert.equal(recallB.items.length, 0, '跨租户搜索 0 行');
});

test('HTR/HCV：describe(aspect=tools|credentials) 只回元数据（8 op 面不变）', async t => {
  const store = tempStore(t);
  const env = { AEC_MCP_LOCAL_MEMORY: 'node', AEC_VAULT_ALLOW_FAKE: '1', AEC_VAULT_PROVIDER: 'fake' };
  const { HostToolStore } = await import('../src/tools/store.mjs');
  const { CredentialVault } = await import('../src/tools/vault.mjs');
  const tools = new HostToolStore({ db: store.db, env, rootDir: join(t.tmp || tmpdir(), 'tools-x') });
  const vault = new CredentialVault({ db: store.db, env });
  vault.set({ provider: 'wechat_mp', account_id: 'acc_1', slot: 'cookie', plaintext: 'SECRET-PLAINTEXT-xyz', scopes: ['publish'] });
  const handlers = createLocalHandlers(store, { env });
  const descTools = JSON.parse((await handlers.describe.handler({ aspect: 'tools' })).content[0].text);
  assert.equal(descTools.aspect, 'tools');
  assert.ok(Array.isArray(descTools.tools));
  const descCreds = JSON.parse((await handlers.describe.handler({ aspect: 'credentials' })).content[0].text);
  assert.equal(descCreds.aspect, 'credentials');
  assert.equal(descCreds.provider, 'fake');
  assert.equal(descCreds.credentials.length, 1);
  assert.equal(descCreds.credentials[0].provider, 'wechat_mp');
  assert.match(descCreds.credentials[0].secret_ref, /^fake:aec\//, '回执只含 secret_ref');
  assert.equal(JSON.stringify(descCreds).includes('SECRET-PLAINTEXT'), false, '回执无明文');
  // 8 op 面不变：LOCAL_OPS 仍是 8 个，describe 是其中之一（aspect 只是可选枚举值）
  const { LOCAL_OPS } = await import('../src/mks/local-handlers.mjs');
  assert.deepEqual([...LOCAL_OPS].sort(), ['describe', 'edit', 'export', 'forget', 'list', 'recall', 'remember', 'show']);
});
