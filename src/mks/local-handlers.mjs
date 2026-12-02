// AEC 5.2.0 O2-01：本地记忆域的共享 handler 集（单一实现，双入口复用）。
//
// 背景（owner 决策 2026-11-27，修订 ADR-AEC-5.0-host-local-memory §3.3 与
// 5.0-R-004 的面隔离条款）：用户单入口优先——公共 aec MCP 内置统一工具
// `aec_local`（op 参数化本文件 8 个操作），装一个 MCP 即获完整能力；
// `--profile local` 独立入口保留为兼容路径。两个入口共用本文件，防漂移。
//
// 硬约束（不变）：
//   - 只访问 Host MKS（host-mks.sqlite），绝不触远端 kernel / roles.sqlite 业务数据。
//   - remember 候选写（candidate），不直接 verified（5.0-R-098 表）。
//   - recall 过 critic，低分不注入 + gaps（5.0-R-099，见 critic.mjs）。
//   - O3-14 rerank：仅 recall、仅 AEC_MKS_RERANK=1 时构造；失败一律 applied:false。
//
// 形态：store=null（lite）时全部操作返回结构化降级回执 host_mks_lite，不建库。
import { z } from 'zod';
import { mksRerank, mksRerankTopN } from './flags.mjs';
import { hostRerankFromEnv, applyMksRerank } from './rerank.mjs';

const text = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }], structuredContent: obj });
const fail = (e) => ({ isError: true, content: [{ type: 'text', text: `[aec_local] ${e?.code || 'error'}: ${e?.message || String(e)}` }], structuredContent: { code: e?.code || 'error', error: e?.message || String(e) } });

export const LOCAL_OPS = ['describe', 'recall', 'remember', 'list', 'show', 'edit', 'forget', 'export'];

/**
 * 共享本地记忆域：8 个操作的 { description, inputSchema, handler } 纯对象。
 * @param {HostMksStore|null} store 已按形态判定的 Host MKS 实例（lite 传 null）
 * @param {object} [opts] env / rerankFn / rerankMeta（测试可注入确定性 rerank）
 */
export function createLocalHandlers(store = null, { env = process.env, rerankFn = undefined, rerankMeta = undefined, scope = null } = {}) {
  // O3-14：rerank 上下文惰性构造；密钥只从 env 读、不进任何回执/日志。
  let _rr = undefined;
  const rerankCtx = () => {
    if (_rr !== undefined) return _rr;
    const built = hostRerankFromEnv(env);
    _rr = built.ok ? { fn: built.rerankFn, meta: built.meta }
      : { fn: null, reason: built.code };
    return _rr;
  };
  // Phase 0（P0-7 spike）→ T-P07 收口：本地记忆作用域。AEC_MCP_LOCAL_SCOPE=1 时 recall 走
  // recallScoped（tenant/user 过滤）、remember 写 host_scope_link；flag off →
  // 旧行为逐字节不变（R-001）。**flag on 且宿主身份解析不到 → 显式 scope_absent
  // 错误（不再静默回退混租召回/写 unknown_owner）——多租户宿主必须先修好身份
  //（rolesDb 设备行 tenant / 凭据 subject），或显式关闭 flag。**
  const scopeEnabled = () => String(env.AEC_MCP_LOCAL_SCOPE ?? '1') === '1';
  const resolveScope = async () => {
    if (!scopeEnabled()) return null;
    const s = typeof scope === 'function' ? await scope() : scope;
    if (!s || typeof s !== 'object' || (s.tenant_id == null && s.user_id == null)) {
      throw Object.assign(new Error('AEC_MCP_LOCAL_SCOPE=1 但宿主身份解析不到（rolesDb 设备行无 tenant、凭据无 subject）：拒绝混租。先修好宿主身份（重新激活/补凭据 subject），或显式关闭 AEC_MCP_LOCAL_SCOPE。'), { code: 'scope_absent' });
    }
    return s;
  };
  const needStore = () => {
    if (!store) throw Object.assign(new Error('Host MKS 处于 lite 形态（未建库）：本地记忆不可用。设 AEC_MCP_LOCAL_MEMORY=node 后重连。'), { code: 'host_mks_lite' });
    return store;
  };

  return {
    describe: {
      description: '宿主本地 MKS 摘要（只读）。aspect=status（库/形态/计数，默认）| ontology（本地概念）| experience（本地经验元素）| tools（宿主工具资产）| credentials（凭据元数据，只含 secret_ref）。任务前先看本地已沉淀了什么。',
      inputSchema: { aspect: z.enum(['status', 'ontology', 'experience', 'tools', 'credentials']).default('status').optional() },
      handler: async (args) => {
        try {
          const s = needStore();
          const aspect = args.aspect || 'status';
          if (aspect === 'ontology') return text({ aspect, concepts: s.listOntologyConcepts({ limit: 100 }) });
          if (aspect === 'experience') return text({ aspect, elements: s.listElements({ latest_only: true, limit: 100 }) });
          // Phase 0.6（HTR/HCV spike）：工具/账号资产摘要。只列元数据；secret_ref 只是
          // 引用（keyring:/dpapi:/file:），明文永远只在 OS keychain/宿主进程内存。
          if (aspect === 'tools') {
            const { HostToolStore } = await import('../tools/store.mjs');
            const tools = new HostToolStore({ db: s.db, env });
            return text({ aspect, tools: tools.list(), usage_recent: s.db.prepare('SELECT tool_id, ok, latency_ms, at FROM host_tool_usage ORDER BY at DESC LIMIT 20').all() });
          }
          if (aspect === 'credentials') {
            const { CredentialVault } = await import('../tools/vault.mjs');
            const vault = new CredentialVault({ db: s.db, env });
            return text({ aspect, provider: vault.providerName, credentials: vault.list() });
          }
          return text({ aspect, ...s.status() });
        } catch (e) { return fail(e); }
      },
    },

    recall: {
      description: '宿主本地记忆/知识检索（只读）。返回经 critic 筛选的高分记忆（带 citation/why/gaps），低分不注入。query 用使用者原话。',
      inputSchema: {
        query: z.string().describe('检索意图/原话'),
        kinds: z.array(z.string()).optional().describe('可选：限定 memory kind'),
        top_k: z.number().int().min(3).max(5).optional().describe('可选：注入条数 3–5'),
      },
      handler: async (args) => {
        try {
          const s = needStore();
          const topK = args.top_k ? { top_k: args.top_k } : {};
          // Phase 0（P0-7 spike）：AEC_MCP_LOCAL_SCOPE=1 且宿主身份可解析 → recallScoped
          //（tenant/user 过滤 + unknown_owner 默认排除）；否则旧行为逐字节不变。
          const sc = await resolveScope();
          if (sc) {
            const r = s.recallScoped({ query: args.query, tenant_id: sc.tenant_id ?? null, user_id: sc.user_id ?? null, kinds: args.kinds || null, opts: topK });
            const out = { code: 'ok', ...r, scope: { tenant_id: sc.tenant_id ?? null, user_id_present: sc.user_id != null } };
            if (mksRerank(env)) {
              const ctx = rerankCtx();
              const rr = await applyMksRerank({ searched: out, rerankFn: rerankFn ?? ctx.fn, query: args.query, topN: mksRerankTopN(env), enabled: true });
              if (rr.rerank) {
                delete rr.rerank.usage;
                if (ctx.reason && rr.rerank.applied === false && !rr.rerank.reason) rr.rerank.reason = ctx.reason;
              }
              return text(rr);
            }
            return text(out);
          }
          const r = s.recall({ query: args.query, kinds: args.kinds || null, opts: topK });
          if (mksRerank(env)) {
            const ctx = rerankCtx();
            const fn = rerankFn ?? ctx.fn;
            const meta = rerankMeta ?? ctx.meta;
            const rr = await applyMksRerank({ searched: r, rerankFn: fn, query: args.query,
              topN: mksRerankTopN(env), enabled: true });
            if (rr.rerank) {
              delete rr.rerank.usage; // token 用量只记总量于评测证据，工具回执不暴露
              if (meta) rr.rerank.endpoint_host = meta.endpoint_host;
              if (ctx.reason && rr.rerank.applied === false && !rr.rerank.reason) rr.rerank.reason = ctx.reason;
            }
            return text({ code: 'ok', ...rr });
          }
          return text({ code: 'ok', ...r });
        } catch (e) { return fail(e); }
      },
    },

    remember: {
      description: '写一条宿主本地候选记忆（任务后的 episode/偏好/纠正）。只写 candidate，需人工核验才 verified。',
      inputSchema: {
        kind: z.enum(['episodic', 'semantic', 'procedural', 'business', 'reflective', 'normative']).describe('记忆类型'),
        summary: z.string().describe('记忆要点（一句话）'),
        title: z.string().optional(),
        content: z.record(z.unknown()).optional(),
        scope: z.enum(['session', 'project', 'tenant', 'global']).optional(),
        confidence: z.number().min(0).max(1).optional(),
      },
      handler: async (args) => {
        try {
          const s = needStore();
          // T-P07：先解析作用域、后写入——身份缺失（scope_absent）时绝不先写后弃。
          const sc = await resolveScope();
          const m = s.putMemory({
            kind: args.kind, summary: args.summary, title: args.title || null,
            content: args.content || {}, scope: args.scope || 'tenant',
            confidence: args.confidence ?? 0.5, status: 'candidate',
            source: { via: 'aec_local.remember' },
          });
          // Phase 0（P0-7 spike）：AEC_MCP_LOCAL_SCOPE=1 时写 host_scope_link ——
          // 没有链接的记忆在 recallScoped 下是 unknown_owner（默认不注入）。
          // flag off → 不写链接，旧行为逐字节不变。
          let scoped = null;
          if (sc) {
            scoped = s.putScopeLink({ object_type: 'memory', object_id: m.memory_id, tenant_id: sc.tenant_id ?? null, user_id: sc.user_id ?? null });
          }
          return text({ code: 'remembered', memory_id: m.memory_id, status: m.status, ...(scoped ? { scope: { tenant_id: scoped.tenant_id ?? null, user_id_present: scoped.user_id != null } } : {}) });
        } catch (e) { return fail(e); }
      },
    },

    list: {
      description: '列出宿主本地记忆（只读）。legacy=true 列出无作用域链接的旧数据（unknown_owner 隔离区）供归属确认。',
      inputSchema: {
        kind: z.string().optional(), status: z.string().optional(), limit: z.number().int().min(1).max(500).optional(),
        legacy: z.boolean().optional().describe('true=列出无 scope link 的旧对象（默认不注入隔离区）'),
        object_type: z.enum(['memory', 'business_term', 'preference', 'episode', 'chunk', 'claim', 'element']).optional(),
      },
      handler: async (args) => {
        try {
          const s = needStore();
          if (args.legacy) return text({ code: 'ok', legacy: true, object_type: args.object_type || 'memory',
            items: s.listLegacy({ object_type: args.object_type || 'memory', limit: args.limit || 500 }) });
          return text({ code: 'ok', items: s.listMemories({ kind: args.kind, status: args.status, limit: args.limit || 100 }) });
        } catch (e) { return fail(e); }
      },
    },

    show: {
      description: '查看一条宿主本地记忆详情（只读）。',
      inputSchema: { memory_id: z.string().describe('记忆 id') },
      handler: async (args) => {
        try {
          const s = needStore();
          const m = s.getMemory({ memory_id: args.memory_id });
          if (!m) return text({ code: 'not_found', memory_id: args.memory_id });
          return text({ code: 'ok', memory: m, scope_link: s.getScopeLink?.({ object_type: 'memory', object_id: args.memory_id }) ?? null });
        } catch (e) { return fail(e); }
      },
    },

    edit: {
      description: '编辑一条候选记忆（title/summary/confidence）。仅 candidate 可改；verified 需人工走审计。',
      inputSchema: {
        memory_id: z.string(), title: z.string().optional(), summary: z.string().optional(),
        confidence: z.number().min(0).max(1).optional(),
      },
      handler: async (args) => {
        try {
          const s = needStore();
          const cur = s.getMemory({ memory_id: args.memory_id });
          if (!cur) return text({ code: 'not_found', memory_id: args.memory_id });
          if (cur.status === 'verified') return text({ code: 'edit_verified_denied', hint: 'verified 记忆不可直接编辑；请新建候选并用 supersedes 关联。' });
          const m = s.updateMemory({ memory_id: args.memory_id, title: args.title, summary: args.summary, confidence: args.confidence });
          return text({ code: 'edited', memory_id: m.memory_id, status: m.status });
        } catch (e) { return fail(e); }
      },
    },

    forget: {
      description: '遗忘一条记忆：status=forgotten，FTS 删除，永不召回（幂等）。',
      inputSchema: { memory_id: z.string() },
      handler: async (args) => {
        try {
          const s = needStore();
          const n = s.forgetMemory({ memory_id: args.memory_id });
          return text({ code: n ? 'forgotten' : 'not_found', memory_id: args.memory_id });
        } catch (e) { return fail(e); }
      },
    },

    export: {
      description: '导出宿主本地 bundle（只读，签名前草案）；用于联邦 export 与备份。',
      inputSchema: { limit: z.number().int().min(1).max(5000).optional() },
      handler: async (args) => {
        try {
          const s = needStore();
          return text({ code: 'ok', bundle: s.exportBundle({ limit: args.limit || 1000 }) });
        } catch (e) { return fail(e); }
      },
    },
  };
}

/**
 * aec_local 统一工具（公共 aec MCP 内置面）的分发层：per-op 必需参数校验。
 * 返回结构化错误（不抛出），与 handler 的 fail() 同格式。
 */
export function validateLocalOp(op, args = {}) {
  if (!LOCAL_OPS.includes(op)) {
    return { code: 'invalid_op', error: `未知 op：${String(op)}（可选 ${LOCAL_OPS.join('/')}）` };
  }
  const need = (field, hint) => {
    const v = args[field];
    if (v === undefined || v === null || v === '') return { code: `missing_${field}`, error: `op=${op} 必填 ${field}${hint ? '：' + hint : ''}` };
    return null;
  };
  if (op === 'recall') { const e = need('query'); if (e) return e; }
  if (op === 'remember') {
    for (const f of ['kind', 'summary']) { const e = need(f); if (e) return e; }
    const KINDS = ['episodic', 'semantic', 'procedural', 'business', 'reflective', 'normative'];
    if (!KINDS.includes(args.kind)) return { code: 'invalid_kind', error: `op=remember kind 必须是 ${KINDS.join('/')}，收到：${String(args.kind)}` };
  }
  if (op === 'show' || op === 'edit' || op === 'forget') { const e = need('memory_id'); if (e) return e; }
  if (op === 'edit') {
    const hasField = args.title !== undefined || args.summary !== undefined || args.confidence !== undefined;
    if (!hasField) return { code: 'nothing_to_edit', error: 'op=edit 至少给 title / summary / confidence 之一' };
  }
  return null;
}
