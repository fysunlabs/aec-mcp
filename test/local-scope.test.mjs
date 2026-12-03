// T-P07（Phase 0 收口）：aec_local 作用域收口。
// ① flag on 且宿主身份解析不到 → 显式 scope_absent（recall/remember 都拒绝，不静默混租）；
// ② 多工作区不串记忆：同库双身份（跨租户 / 同租户跨 user）互不可见；
// ③ 旧 unknown_owner 迁移确认：list(legacy) → claimLegacy 显式绑定 → recallScoped 命中。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostMksStore } from '../src/mks/store.mjs';
import { createLocalHandlers } from '../src/mks/local-handlers.mjs';

function tempStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'aec-t07-'));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* win */ } });
  return new HostMksStore({ path: join(dir, 'host-mks.sqlite'), env: { AEC_MCP_LOCAL_MEMORY: 'node' } });
}

const parse = (r) => JSON.parse(r.content[0].text);
const errCode = (r) => (r.isError ? r.structuredContent?.code : null);

test('T-P07 ①：flag on 且身份缺失 → scope_absent（recall/remember 均拒绝，不静默回退）', async t => {
  const store = tempStore(t);
  const handlers = createLocalHandlers(store, { env: { AEC_MCP_LOCAL_MEMORY: 'node', AEC_MCP_LOCAL_SCOPE: '1' }, scope: null });
  assert.equal(errCode(await handlers.recall.handler({ query: '任何东西' })), 'scope_absent', 'recall：身份缺失显式报错');
  assert.equal(errCode(await handlers.remember.handler({ kind: 'episodic', summary: '不该被写入' })), 'scope_absent', 'remember：身份缺失拒绝写入（不落 unknown_owner）');
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM host_memory').get().n, 0, '没有任何记忆被写入');
  // 异步 provider 返回空同样 scope_absent
  const handlers2 = createLocalHandlers(store, { env: { AEC_MCP_LOCAL_MEMORY: 'node', AEC_MCP_LOCAL_SCOPE: '1' }, scope: async () => null });
  assert.equal(errCode(await handlers2.recall.handler({ query: 'x' })), 'scope_absent');
  // flag off：旧行为不变（R-001）——recall/remember 照常，无 scope 键
  const off = createLocalHandlers(store, { env: { AEC_MCP_LOCAL_MEMORY: 'node', AEC_MCP_LOCAL_SCOPE: '0' } });
  const offRemember = parse(await off.remember.handler({ kind: 'episodic', summary: '旧路径' }));
  assert.equal(offRemember.code, 'remembered');
  assert.equal(offRemember.scope, undefined);
});

test('T-P07 ②：多工作区不串记忆——同库双身份跨租户/跨 user 互不可见', async t => {
  const store = tempStore(t);
  const wsA = createLocalHandlers(store, { env: { AEC_MCP_LOCAL_MEMORY: 'node', AEC_MCP_LOCAL_SCOPE: '1' }, scope: { tenant_id: 'ten_a', user_id: 'u1' } });
  const wsB = createLocalHandlers(store, { env: { AEC_MCP_LOCAL_MEMORY: 'node', AEC_MCP_LOCAL_SCOPE: '1' }, scope: { tenant_id: 'ten_b', user_id: 'u2' } });
  const wsA2 = createLocalHandlers(store, { env: { AEC_MCP_LOCAL_MEMORY: 'node', AEC_MCP_LOCAL_SCOPE: '1' }, scope: { tenant_id: 'ten_a', user_id: 'u3' } });
  const mA = parse(await wsA.remember.handler({ kind: 'episodic', summary: '工作区 A 的部署偏好 zebra' }));
  assert.equal(mA.scope?.tenant_id, 'ten_a');
  const recallA = parse(await wsA.recall.handler({ query: 'zebra' }));
  assert.equal(recallA.items.length, 1, '本工作区命中');
  const recallB = parse(await wsB.recall.handler({ query: 'zebra' }));
  assert.equal(recallB.items.length, 0, '跨租户 0 行');
  const recallA2 = parse(await wsA2.recall.handler({ query: 'zebra' }));
  assert.equal(recallA2.items.length, 0, '同租户不同 user 0 行');
  // 工作区 B 写自己的记忆，互不污染
  const mB = parse(await wsB.remember.handler({ kind: 'episodic', summary: '工作区 B 的发布纪律 zebra' }));
  const recallB2 = parse(await wsB.recall.handler({ query: 'zebra' }));
  assert.equal(recallB2.items.length, 1);
  assert.equal(recallB2.items[0].memory_id, mB.memory_id, 'B 只看到自己的');
});

test('T-P07 ③：旧 unknown_owner 迁移确认——list(legacy) 只列不猜；claimLegacy 显式绑定后召回可见', async t => {
  const store = tempStore(t);
  // flag off 时代写入的旧记忆：无 scope link（unknown_owner 隔离区）
  const legacyHandlers = createLocalHandlers(store, { env: { AEC_MCP_LOCAL_MEMORY: 'node', AEC_MCP_LOCAL_SCOPE: '0' } });
  const legacy = parse(await legacyHandlers.remember.handler({ kind: 'semantic', summary: '旧工作区的部署纪律' }));
  assert.equal(store.getScopeLink({ object_type: 'memory', object_id: legacy.memory_id }), null);
  // scoped 身份下默认不可见（unknown_owner 不注入）
  const scoped = createLocalHandlers(store, { env: { AEC_MCP_LOCAL_MEMORY: 'node', AEC_MCP_LOCAL_SCOPE: '1' }, scope: { tenant_id: 'ten_a', user_id: 'u1' } });
  assert.equal(parse(await scoped.recall.handler({ query: '部署纪律' })).items.length, 0);
  // list(legacy) 只列不猜归属
  const legacyList = parse(await legacyHandlers.list.handler({ legacy: true, object_type: 'memory' }));
  assert.equal(legacyList.legacy, true);
  assert.ok(legacyList.items.some(i => i.memory_id === legacy.memory_id), '旧数据在隔离区清单里（list 只列不猜归属）');
  // 显式确认归属 → claimLegacy 绑定 → scoped 召回可见
  const link = store.claimLegacy({ object_type: 'memory', object_id: legacy.memory_id, tenant_id: 'ten_a', user_id: 'u1' });
  assert.equal(link.tenant_id, 'ten_a');
  assert.equal(link.user_id, 'u1');
  const after = parse(await scoped.recall.handler({ query: '部署纪律' }));
  assert.equal(after.items.length, 1, '确认归属后 scoped 召回命中');
  // claimLegacy 拒绝自动推断（缺 subject 报错）
  assert.throws(() => store.claimLegacy({ object_type: 'memory', object_id: legacy.memory_id, tenant_id: 'ten_a' }), e => e.code === 'subject_required');
});
