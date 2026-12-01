// 2.3.0 认知基座统一：自动配置 / 路径规范 / legacy 合并 / 降级回执带根因。
// 背景：2026-11-25 "基座错位"事故（孤儿库 %APPDATA%）+ 2026-12-01 C 盘满时
// 显式 node 也被降级 lite → 用户侧经验包报"本地本体论/记忆/知识库/数据库不可用"。
// 本文件锁定三条系统性修复：
//   ① 基座路径与身份目录解耦（同机所有入口共用同一规范库）；
//   ② MCP 加载期 ensureCognitionBase 自动配置 + 一次性 legacy 合并（幂等）；
//   ③ lite 判定只由 Node<22/显式触发；磁盘不足仅警告，且降级回执带根因。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createMcpV2 } from '../src/mcp.mjs';
import { ensureCognitionBase, detectLocalHostModeDetailed } from '../src/mcp-local.mjs';
import { HostMksStore, resolveHostMksPath, defaultHostMksDir, legacyHostMksCandidates } from '../src/mks/store.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'aec-base-'));
const call = (s, name, args = {}) => s._registeredTools[name].handler(args);
const sc = (r) => r.structuredContent;
const fakeKernel = { async call() { return { code: 'no_match' }; } };
const cleanup = (dirs) => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); };
// 隔离 env：HOME/USERPROFILE 指向临时目录，legacy 候选绝不触真实 ~/.config 基座
const isoEnv = (dbPath, extra = {}) => ({
  AEC_MCP_LOCAL_MEMORY: 'node', AEC_MCP_HOST_MKS_DB: dbPath,
  HOME: tmpdir(), USERPROFILE: tmpdir(), ...extra,
});

test('路径规范：explicit > AEC_MCP_HOST_MKS_DB > 机器规范路径；不再随 AEC_IDENTITY_DIR/XDG/APPDATA 漂移', () => {
  const dir = tmp();
  const canonical = join(defaultHostMksDir(), 'host-mks.sqlite');
  assert.equal(resolveHostMksPath({ env: {} }), canonical, '无 env → 机器规范路径');
  // 精简 env（各类 env 全部不一致）结果恒定 —— 同机入口共用同一库的根基
  const noisy = { AEC_IDENTITY_DIR: '/a', XDG_CONFIG_HOME: '/b', APPDATA: '/c', HOME: '/d', USERPROFILE: '/e' };
  assert.equal(resolveHostMksPath({ env: noisy }), canonical, '身份/区域 env 不再影响基座路径');
  assert.equal(resolveHostMksPath({ env: { AEC_MCP_HOST_MKS_DB: '/x/m.sqlite' } }), '/x/m.sqlite', '显式 env 指定仍最高优先（测试/运维）');
  assert.equal(resolveHostMksPath({ env: noisy, explicit: '/y/m.sqlite' }), '/y/m.sqlite', '显式参数最高');
  // legacy 候选=旧推导链全部路径（含 AEC_IDENTITY_DIR），供一次性合并
  const cands = legacyHostMksCandidates({ env: noisy });
  assert.ok(cands.some((p) => p.toLowerCase().endsWith('a\\host-mks.sqlite') || p.endsWith('a/host-mks.sqlite')), '候选含 AEC_IDENTITY_DIR 推导路径');
  cleanup([dir]);
});

test('ensureCognitionBase：全新机器加载即建库（0700 目录 + schema 迁移到位）', () => {
  const dir = tmp();
  const dbPath = join(dir, 'nested', 'host-mks.sqlite');
  const base = ensureCognitionBase({ env: isoEnv(dbPath) });
  assert.equal(base.mode, 'node');
  assert.equal(base.ready, true, '基座就绪');
  assert.equal(base.error, null);
  assert.ok(existsSync(dbPath), '加载期已建库（不再等首次 aec_local 调用）');
  assert.equal(base.counts.memory, 0);
  const store = new HostMksStore({ path: dbPath, env: isoEnv(dbPath) });
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 4, 'schema 迁移到位（v4=Phase 0.6 spike）');
  store.close();
  cleanup([dir]);
});

test('ensureCognitionBase：显式 lite 不建库；返回结构化 error 供启动日志/降级回执', () => {
  const dir = tmp();
  const dbPath = join(dir, 'host-mks.sqlite');
  const base = ensureCognitionBase({ env: { ...isoEnv(dbPath), AEC_MCP_LOCAL_MEMORY: 'lite' } });
  assert.equal(base.mode, 'lite');
  assert.equal(base.ready, false);
  assert.ok(base.error, 'lite 时 error 带原因');
  assert.equal(existsSync(dbPath), false, 'lite 不建库');
  const oldNode = ensureCognitionBase({ env: isoEnv(dbPath), detect: detectLocalHostModeDetailed({ env: isoEnv(dbPath), nodeMajor: 20 }) });
  assert.equal(oldNode.mode, 'lite');
  assert.ok(oldNode.error.includes('Node'), 'Node<22 → lite 且 reason 可读');
  cleanup([dir]);
});

test('legacy 合并：基座为空时自动并入旧链路库数据（记忆+FTS+scope_link），幂等重跑不重复，非空规范库不回灌', () => {
  const dir = tmp();
  const legacyPath = join(dir, 'legacy', 'host-mks.sqlite');
  const canonPath = join(dir, 'canonical', 'host-mks.sqlite');
  // 造一个有数据的 legacy 库（正规 API 写入：memory + verified + scope_link）
  const legacy = new HostMksStore({ path: legacyPath, env: isoEnv(legacyPath) });
  const m1 = legacy.putMemory({ kind: 'semantic', title: '人设档案', summary: 'X 主号人设：AI 科技资讯博主', confidence: 0.95, status: 'verified' });
  legacy.putScopeLink({ object_type: 'memory', object_id: m1.memory_id, tenant_id: 'default', user_id: 'wuron-workbuddy-run' });
  const m2 = legacy.putMemory({ kind: 'procedural', title: '采集流程', summary: '浏览器采集后结构化落盘' });
  legacy.close();

  // 规范库为空 → ensure 自动合并（AEC_IDENTITY_DIR 指向 legacy 目录模拟旧链路残留）
  const env = isoEnv(canonPath, { AEC_IDENTITY_DIR: join(dir, 'legacy') });
  const base = ensureCognitionBase({ env });
  assert.equal(base.ready, true);
  assert.equal(base.migrated.length, 1, 'legacy 库被合并');
  assert.equal(base.migrated[0].counts.host_memory, 2, '两条记忆全部迁入');
  assert.equal(base.migrated[0].rows, 3, '总行数=2 记忆+1 scope_link');
  assert.equal(base.counts.memory, 2);

  const canon = new HostMksStore({ path: canonPath, env: isoEnv(canonPath) });
  const got = canon.getMemory({ memory_id: m1.memory_id });
  assert.equal(got.status, 'verified', 'status 原样保留');
  assert.deepEqual(canon.getScopeLink({ object_type: 'memory', object_id: m1.memory_id })?.user_id, 'wuron-workbuddy-run', 'scope_link 随行迁移');
  assert.ok(canon.searchMemories({ query: '人设' }).some((m) => m.memory_id === m1.memory_id), '合并后 FTS 可检索');
  assert.ok(existsSync(legacyPath), 'legacy 源文件保留（取证，不删）');

  // 幂等重跑：不重复、不报错
  legacy.close();
  const again = ensureCognitionBase({ env });
  assert.equal(again.migrated.length, 0, 'meta 标记后不再回灌');
  assert.equal(again.counts.memory, 2);

  // 非空规范库不回灌：清掉 marker 模拟旧版本升级场景，仍不合并
  canon.db.prepare("DELETE FROM meta WHERE key='legacy_merge_at'").run();
  const third = ensureCognitionBase({ env });
  assert.equal(third.migrated.length, 0, '规范库非空 → 跳过迁移（不覆盖用户数据）');
  assert.equal(third.counts.memory, 2);
  canon.close();
  cleanup([dir]);
});

test('mergeLegacyFrom：同 id 幂等去重；自合并/缺源明确拒绝', () => {
  const dir = tmp();
  const srcPath = join(dir, 'src.sqlite');
  const dstPath = join(dir, 'dst.sqlite');
  const src = new HostMksStore({ path: srcPath, env: isoEnv(srcPath) });
  const sm = src.putMemory({ kind: 'business', title: '术语', summary: 'GH-TREND=GitHub Trending' });
  src.close();
  const dst = new HostMksStore({ path: dstPath, env: isoEnv(dstPath) });
  const r1 = dst.mergeLegacyFrom(srcPath);
  assert.equal(r1.rows, 1);
  const r2 = dst.mergeLegacyFrom(srcPath, { source_label: 're-run' });
  assert.equal(r2.rows, 0, '同 id 第二次合并 0 行（幂等）');
  assert.equal(dst.listMemories({}).length, 1);
  assert.ok(dst.listMemories({})[0].memory_id === sm.memory_id);
  assert.throws(() => dst.mergeLegacyFrom(dstPath), (e) => e.code === 'legacy_source_is_self', '拒绝自合并');
  assert.throws(() => dst.mergeLegacyFrom(join(dir, 'nope.sqlite')), (e) => e.code === 'legacy_source_missing', '缺源明确报错');
  dst.close();
  cleanup([dir]);
});

test('MCP 面：aec_local 在 lite/建库失败时回执带根因（db 路径 + reason），不再只说"设 node 后重连"', async () => {
  const dir = tmp();
  // 显式 lite → getStore 判 lite → 回执带 db 路径
  const s = createMcpV2(fakeKernel, { profile: 'run', env: { ...isoEnv(join(dir, 'x.sqlite')), AEC_MCP_LOCAL_MEMORY: 'lite' } });
  const r = await call(s, 'aec_local', { op: 'describe' });
  assert.equal(sc(r).code, 'host_mks_lite');
  assert.ok(r.content[0].text.includes('db='), '回执含基座路径');
  assert.ok(r.content[0].text.includes('不可用'), '回执明说认知基座不可用');
  s._hostMks.close();

  // 建库失败（父"目录"实为文件，mkdir ENOTDIR）→ detect_error 进回执（真实运行态可达）
  const blocker = join(dir, 'blocker');
  writeFileSync(blocker, 'not-a-dir'); // blocker 是文件 → 其下无法建目录
  const dbPath = join(blocker, 'nested', 'host-mks.sqlite');
  const s2 = createMcpV2(fakeKernel, { profile: 'run', env: isoEnv(dbPath) });
  const r2 = await call(s2, 'aec_local', { op: 'describe' });
  assert.equal(sc(r2).code, 'host_mks_lite');
  assert.ok(r2.content[0].text.includes('db='), '回执含基座路径');
  assert.ok(r2.content[0].text.includes('建库失败'), '回执如实报告建库失败');
  s2._hostMks.close();
  cleanup([dir]);
});

test('MCP 面：node 形态加载期即完成基座配置，首次 aec_local describe 直接有库（磁盘满机器不再误降级）', async () => {
  const dir = tmp();
  const dbPath = join(dir, 'host-mks.sqlite');
  // 模拟 C 盘满：probe 注入 0 字节可用（低于 2GB 阈值）——仍应建库可用
  const base = ensureCognitionBase({
    env: { AEC_MCP_LOCAL_MEMORY: 'node', AEC_MCP_HOST_MKS_DB: dbPath },
    detect: detectLocalHostModeDetailed({ env: isoEnv(dbPath), probe: () => 0 }),
  });
  assert.equal(base.ready, true, '磁盘 0 可用仍就绪（警告不降级）');
  assert.ok(base.warnings.some((w) => w.includes('磁盘')), '启动日志可感知磁盘风险');

  const s = createMcpV2(fakeKernel, { profile: 'run', env: isoEnv(dbPath) });
  const d = await call(s, 'aec_local', { op: 'describe' });
  assert.equal(sc(d).code, undefined, 'node 形态 describe 正常（非 host_mks_lite）');
  assert.equal(sc(d).aspect, 'status');
  assert.equal(sc(d).counts.memory, base.counts.memory, '工具面看到的就是加载期配置好的同一基座');
  s._hostMks.close();
  cleanup([dir]);
});
