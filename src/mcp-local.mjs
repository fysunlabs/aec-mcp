// AEC 5.0.0 P2-2：`aec_local` 宿主本地工具面（aec-mcp --profile local）。
//
// 5.2.0 O2-01 修订（owner 决策 2026-11-27）：公共 aec MCP 内置统一工具
// `aec_local`（op 参数化），单入口即完整能力；本入口保留为兼容路径，工具
// 定义与公共面共用 src/mks/local-handlers.mjs（单一实现，防漂移）。
//
// 2.3.0 认知基座统一（2026-11-30 事故复盘 + 12-01"经验包报认知基座无法使用"根因修复）：
//   ① detectLocalHostModeDetailed：基座判定不再是"磁盘小→整座基座打死 lite"。
//      磁盘不足/余量未知只降级为**带警告的 node**（读写照常，写满时收到 typed 存储错误）；
//      lite 仅在显式指定或 Node<22（node:sqlite 不可用）时出现。修复两个死锁：
//      - 目录不存在 → statfs ENOENT → 曾被判 lite（且报错提示"设 node"也无效）；
//        现在回溯最近存在的祖先目录取同卷余量。
//      - C 盘满（<2GB）→ 曾把显式 AEC_MCP_LOCAL_MEMORY=node 也强制 lite，
//        报错提示与真实原因不符（12-01 用户侧"本地本体论/记忆/知识库/数据库不可用"）。
//   ② ensureCognitionBase：MCP 加载期自动配置基座——建目录(0700)→建库(幂等迁移)→
//      一次性合并 legacy 库（旧推导链路径）→ 返回健康摘要供启动日志与降级回执使用。
//   ③ 基座路径与身份目录解耦（见 mks/store.mjs resolveHostMksPath 2.3.0 语义）：
//      同机所有入口（WorkBuddy mcp.json / 专家包 / 裸 CLI）共用同一规范库。
//
// 硬约束：
//   - 只访问 Host MKS（host-mks.sqlite），绝不触远端 kernel / roles.sqlite 业务数据。
//   - remember 候选写（candidate），不直接 verified（5.0-R-098 表）。
//   - recall 过 critic，低分不注入 + gaps（5.0-R-099，见 critic.mjs）。
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { statfsSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { warn } from './edge/util.mjs';
import { resolveHostMksPath, legacyHostMksCandidates, HostMksStore } from './mks/store.mjs';
import { createLocalHandlers, LOCAL_OPS } from './mks/local-handlers.mjs';

const DEFAULT_MIN_FREE_BYTES = 2 * 1024 * 1024 * 1024; // ≥2GB（§5.9，仅作警告阈值）

function minFreeBytes(env) {
  const mb = Number(env.AEC_MCP_LOCAL_MEMORY_MIN_FREE_MB);
  return Number.isFinite(mb) && mb >= 0 ? mb * 1024 * 1024 : DEFAULT_MIN_FREE_BYTES;
}

const fmtBytes = (n) => {
  if (!Number.isFinite(n)) return String(n);
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = n, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)}${units[i]}`;
};

/**
 * 真实磁盘余量探测：目标目录不存在时回溯最近存在的祖先目录取同卷余量
 * （修复 statfs ENOENT 死锁），全部失败返回 { known:false }。只读、零副作用。
 */
function realFreeBytes(dirPath) {
  let cur = dirPath;
  for (let i = 0; i < 48; i++) {
    try { const s = statfsSync(cur); return { free: s.bavail * s.bsize, known: true }; }
    catch {
      const parent = dirname(cur);
      if (!parent || parent === cur) break;
      cur = parent;
    }
  }
  return { free: null, known: false };
}

/**
 * Host MKS 形态判定（详细版，可注入 probe/nodeMajor 便于测试）。
 * 判定语义（2.3.0）：
 *   - 显式 AEC_MCP_LOCAL_MEMORY=lite/sovereign 直接生效；
 *   - Node < 22 → lite（node:sqlite 不可用），reason/hint 带恢复指引；
 *   - 其余 → node。磁盘不足/余量未知**不降级**，只产 warnings（保持可用），
 *     阈值可经 AEC_MCP_LOCAL_MEMORY_MIN_FREE_MB 调整（MB）。
 * 返回 { mode, explicit, node_major, node_ok, db_path, disk:{free_bytes,known},
 *        min_free_bytes, warnings, reason, hint }。
 */
export function detectLocalHostModeDetailed({ env = process.env, probe = null, nodeMajor = null } = {}) {
  const dbPath = resolveHostMksPath({ env });
  const dir = dirname(dbPath);
  const explicit = String(env.AEC_MCP_LOCAL_MEMORY ?? '').trim().toLowerCase();
  const major = nodeMajor ?? Number((process.versions.node || '0').split('.')[0]);
  const nodeOk = major >= 22;
  const minFree = minFreeBytes(env);
  let disk = { free: null, known: false };
  if (probe) {
    try { disk = { free: Number(probe(dir)) || 0, known: true }; }
    catch { disk = { free: null, known: false }; }
  } else {
    disk = realFreeBytes(dir);
  }
  const warnings = [];
  let mode, reason = null, hint = null;
  if (explicit === 'lite' || explicit === 'sovereign') {
    mode = explicit;
  } else if (!nodeOk) {
    mode = 'lite';
    reason = `Node ${major} < 22（node:sqlite 需要 Node22+）`;
    hint = '升级 Node ≥ 22 后重连；或显式 AEC_MCP_LOCAL_MEMORY=lite 停用本地基座（检索走云端）。';
  } else {
    mode = 'node';
    if (!disk.known) {
      warnings.push(`磁盘余量未知（statfs 失败，已回溯最近存在祖先目录仍失败）：db=${dbPath}。基座保持可用；磁盘写满时写入会收到 typed 存储错误。`);
    } else if (disk.free < minFree) {
      warnings.push(`磁盘可用 ${fmtBytes(disk.free)}，低于建议值 ${fmtBytes(minFree)}（阈值可经 AEC_MCP_LOCAL_MEMORY_MIN_FREE_MB 调整）：db=${dbPath}。基座保持可用、不降级 lite；请尽快清理磁盘，写满时写入会报错。`);
    }
  }
  return {
    mode, explicit: explicit || null, node_major: major, node_ok: nodeOk,
    db_path: dbPath, disk: { free_bytes: disk.free, known: disk.known },
    min_free_bytes: minFree, warnings, reason, hint,
  };
}

/**
 * Host MKS 形态判定（兼容入口，返回 'node' | 'sovereign' | 'lite'）。
 * 2.3.0 语义修订：磁盘不足不再把 node 降级 lite（见 detectLocalHostModeDetailed）。
 */
export function detectLocalHostMode({ env = process.env, probe = null, nodeMajor = null } = {}) {
  const d = detectLocalHostModeDetailed({ env, probe, nodeMajor });
  if (d.mode === 'lite' && d.reason) warn(`[aec_local] ${d.reason}：Host MKS 降级为 lite，本地认知基座（本体/记忆/知识库）不可用。${d.hint || ''}`);
  return d.mode;
}

/** 只读探查一个候选 legacy 库的内容行数（无表/打不开 → 0）。 */
function legacyContentRows(path) {
  try {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      let n = 0;
      for (const t of ['host_memory', 'host_document', 'host_chunk', 'host_claim', 'host_element', 'host_business_term', 'host_ontology', 'host_fact', 'host_delta', 'host_observation']) {
        try { n += db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n; } catch { /* 旧 schema 缺表 */ }
      }
      return n;
    } finally { try { db.close(); } catch { /* ignore */ } }
  } catch { return 0; }
}

/**
 * 认知基座自动配置（2.3.0）：MCP 加载期调用一次。
 *   mkdir(0700) → 开库（幂等迁移到最新 schema）→ 规范库为空且从未迁移过时，
 *   逐个合并 legacy 候选库（旧推导链路径，源文件保留不删）→ 返回健康摘要。
 * 失败不抛出（降级启动哲学）：结果带 error 供启动日志与 aec_local 降级回执引用。
 * @returns {{ mode, db_path, ready, migrated: Array<{source,rows,counts}>, counts, warnings, error }}
 */
export function ensureCognitionBase({ env = process.env, actor = 'ensure-cognition-base', detect = null } = {}) {
  const d = detect ?? detectLocalHostModeDetailed({ env });
  const base = {
    mode: d.mode, db_path: d.db_path, ready: false,
    migrated: [], counts: null, warnings: [...d.warnings],
    error: (d.mode !== 'node' && d.mode !== 'sovereign') ? (d.reason || `Host MKS 处于 ${d.mode} 形态`) : null,
  };
  if (d.mode !== 'node' && d.mode !== 'sovereign') return base;
  try {
    mkdirSync(dirname(d.db_path), { recursive: true, mode: 0o700 });
    const store = new HostMksStore({ path: d.db_path, env: { ...env, AEC_MCP_LOCAL_MEMORY: d.mode }, actor });
    try {
      base.ready = true;
      base.error = null;
      // 一次性 legacy 合并：仅当规范库为空且此前未迁移过（防清空后回灌/防重复搬运）。
      const marker = (() => { try { return store.db.prepare("SELECT value FROM meta WHERE key='legacy_merge_at'").get(); } catch { return null; } })();
      const empty = Object.values(store.contentCounts()).every((n) => !n);
      if (!marker && empty) {
        const self = resolve(d.db_path);
        for (const cand of legacyHostMksCandidates({ env })) {
          if (resolve(cand) === self) continue;
          if (!existsSync(cand)) continue;
          if (!legacyContentRows(cand)) continue;
          try { base.migrated.push(store.mergeLegacyFrom(cand, { source_label: cand })); }
          catch (e) { base.warnings.push(`legacy 基座合并失败（${cand}）：${e?.message || e}`); }
        }
      }
      base.counts = store.contentCounts();
    } finally { store.close(); }
  } catch (e) {
    base.error = `${e?.code || 'error'}: ${e?.message || String(e)}`;
  }
  return base;
}

/**
 * 创建 aec_local MCP server（兼容入口；8 工具 = 共享域的 1:1 顶级注册）。
 * @param {HostMksStore} store 已按 detectLocalHostMode 构造的 Host MKS 实例
 *        （lite 形态传 null，此时工具返回明确降级回执，不建库）。
 */
export function createLocalMcp(store = null, { env = process.env, rerankFn = undefined, rerankMeta = undefined } = {}) {
  const domain = createLocalHandlers(store, { env, rerankFn, rerankMeta });
  const server = new McpServer({ name: 'aec-mcp-local', version: '2.3.0' }, {
    instructions: '宿主本地语义/记忆/本体/知识基座（Host MKS，host-mks.sqlite，同机所有入口共用）。任务前 describe+recall 取上下文，任务后 remember 记候选记忆。只读工具不写宿主项目；remember 只写本机基座 candidate，不直接改用户项目。MCP 加载时已自动配置基座（ensureCognitionBase：建库+合并 legacy）；磁盘不足只警告不降级。与公共 aec/aec_author 完全独立。（5.2.0 起这些能力已并入公共 aec MCP 的 aec_local 工具；新配置建议只用公共 aec 入口。）',
  });
  for (const op of LOCAL_OPS) {
    const def = domain[op];
    server.registerTool(op, { description: def.description, inputSchema: def.inputSchema }, def.handler);
  }
  return server;
}
