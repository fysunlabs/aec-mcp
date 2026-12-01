// Host Capability Plane（HCP）边端探测 —— Phase 0.5 spike → Phase 0 收口 T-H1（多平台 + 静态合并 + stale 语义）。
//
// 职责边界（§3.1 设计原则）：
//   - 边端负责感知（本机有什么），内核保持 host-agnostic（只做 requires×capabilities 纯比对）。
//   - 能力是事实，不是配置：每条带 source/observed_at/status/ttl；stale/unknown 不能当 ok。
//   - 探测不携带任何凭据；网络探测只做 DNS/TCP 连通性。
//   - 探测结果经 open 的 transport header（x-aec-host-capabilities，base64url JSON）注入，
//     不进 MCP 工具字段、不新增公共 op。
//   - R-001：AEC_HCP_PROBE=0 时完全不探测、不发 header（旧边端行为）。
//
// T-H1（Phase 0 收口）新增：
//   - platform 可注入（win32/darwin/linux 三平台模拟测试 + 真机）；按平台探测浏览器安装路径。
//   - AEC_HOST_CAPABILITIES_FILE 静态能力清单（0600）：运维声明的事实合并进快照（覆盖探测）。
//     刻意不用 AEC_HOST_CAPABILITIES——该名已被 edge/l0.mjs 的 side_effect 内联声明占用（shape 不同）。
//   - TTL 过期且重探失败 → 快照整体降级 stale（stale 不能当 ok）；每条带 source/observed_at/status。
import { connect } from 'node:net';
import { existsSync, statSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';

export const HOST_CAPABILITIES_SCHEMA = 'aec.host-capabilities/v1';
const DEFAULT_CDP_URL = 'http://127.0.0.1:9222';
const PROBE_TIMEOUT_MS = 1000;

const atIso = (now) => new Date(now).toISOString();

// --- 平台矩阵：各平台常见浏览器可执行文件（存在性探测，只看 fs，不启动进程） --------
const BROWSER_PATHS = {
  win32: {
    chrome: () => [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ],
    edge: () => [
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    ],
  },
  darwin: {
    chrome: () => ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
    edge: () => ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
  },
  linux: {
    chrome: () => ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'],
    edge: () => ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable'],
  },
};

function probeBrowserExecutables(platform, now) {
  const table = BROWSER_PATHS[platform] ?? {};
  const out = {};
  for (const [name, pathsOf] of Object.entries(table)) {
    const observed_at = atIso(now());
    const hit = (pathsOf() || []).find(p => p && existsSync(p));
    out[name] = hit
      ? { status: 'installed', observed_at, source: 'fs', path: hit }
      : { status: 'missing', observed_at, source: 'fs' };
  }
  return out;
}

// --- 单项探测 ---------------------------------------------------------------

// browser.cdp：GET {cdp}/json/version，1s 超时。不带任何凭据。
async function probeCdp(fetchImpl, cdpUrl, now) {
  const observed_at = atIso(now());
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
    const res = await fetchImpl(new URL('/json/version', cdpUrl), { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return { status: 'missing', observed_at, source: 'http', error: `HTTP ${res.status}` };
    const body = await res.json().catch(() => ({}));
    return { status: 'ok', observed_at, source: 'http', endpoint: cdpUrl, browser: body.Browser ?? null, webSocket: body.webSocketDebuggerUrl ?? null };
  } catch (e) {
    return { status: 'missing', observed_at, source: 'http', error: String(e?.cause?.code || e?.name || e?.message || 'unreachable') };
  }
}

// browser.playwright_core：尝试 import('playwright-core') / AEC_PLAYWRIGHT_CORE。
async function probePlaywrightCore(env, now) {
  const observed_at = atIso(now());
  const explicit = env.AEC_PLAYWRIGHT_CORE || null;
  try {
    const spec = explicit ? new URL(`file:///${String(explicit).replace(/\\/g, '/')}`).href : 'playwright-core';
    const mod = await import(spec);
    return { status: 'ok', observed_at, source: 'import', version: mod?.version ?? null, path: explicit ?? null };
  } catch (e) {
    return { status: 'missing', observed_at, source: 'import', path: explicit ?? null, error: String(e?.code || e?.message || 'import_failed').slice(0, 120) };
  }
}

// credentials.<provider>：只检查"有没有、是否过期"，绝不读取/返回明文。
// 来源优先级：host_binding（host-mks.sqlite）> 0600 会话文件。
function probeCredentialFile(path, now) {
  const observed_at = atIso(now());
  if (!existsSync(path)) return { status: 'missing', observed_at, source: 'file', path: null };
  let meta = {};
  try { meta = JSON.parse(readFileSync(path, 'utf8')); } catch { meta = {}; }
  const expiresAt = meta.expires_at ?? meta.expiresAt ?? null;
  const expired = expiresAt ? Date.parse(expiresAt) <= now() : false;
  return { status: expired ? 'stale' : 'ok', observed_at, source: 'file', expires_at: expiresAt ?? null };
}

// network.egress：DNS/TCP 到目标 host:443（1s 超时，不带凭据）。
function probeEgress(host, now) {
  return new Promise((resolveEgress) => {
    const observed_at = atIso(now());
    const socket = connect({ host, port: 443, timeout: PROBE_TIMEOUT_MS });
    const done = (status, error = null) => { try { socket.destroy(); } catch { /* ignore */ } resolveEgress({ host, status, observed_at, source: 'tcp', ...(error ? { error } : {}) }); };
    socket.on('connect', () => done('ok'));
    socket.on('timeout', () => done('missing', 'timeout'));
    socket.on('error', (e) => done('missing', String(e.code || e.message).slice(0, 80)));
  });
}

// --- AEC_HOST_CAPABILITIES_FILE：静态能力清单（T-H1） -------------------------

/**
 * 读运维静态能力清单（aec.host-capabilities/v1 子集，0600）。
 * - 文件不存在/非法/权限过宽 → 拒绝加载并给 note（fail-closed，不中断探测）；
 * - posix 权限位要求 0600（group/other 无位）；win32 权限位是伪值（0o666 伪差），
 *   跳过 mode 检查，仍要求常规文件。
 * @returns {{ static: object|null, notes: string[] }}
 */
export function loadStaticCapabilities(env = process.env, now = Date.now) {
  const file = env.AEC_HOST_CAPABILITIES_FILE;
  if (!file || !String(file).trim()) return { static: null, notes: [] };
  const notes = [];
  if (!existsSync(file)) {
    notes.push(`AEC_HOST_CAPABILITIES_FILE 不存在，已忽略：${file}`);
    return { static: null, notes };
  }
  const st = statSync(file);
  if (!st.isFile()) {
    notes.push(`AEC_HOST_CAPABILITIES_FILE 不是常规文件，已忽略：${file}`);
    return { static: null, notes };
  }
  if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
    notes.push(`AEC_HOST_CAPABILITIES_FILE 权限过宽（0${(st.mode & 0o777).toString(8)}，要求 0600），已拒绝加载`);
    return { static: null, notes };
  }
  let parsed = null;
  try { parsed = JSON.parse(readFileSync(file, 'utf8')); } catch {
    notes.push(`AEC_HOST_CAPABILITIES_FILE 不是合法 JSON，已忽略`);
    return { static: null, notes };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    notes.push(`AEC_HOST_CAPABILITIES_FILE 顶层必须是对象，已忽略`);
    return { static: null, notes };
  }
  return { static: parsed, notes };
}

// 静态条目覆盖动态探测（运维事实 > 探测猜测）；动态探测出的条目保留自己的 source。
// 子对象域浅合并；数组域（tools 等）整体替换；每条缺 source/observed_at 时补 static/当前时间。
function mergeStaticCapabilities(dynamic, staticCaps, now) {
  if (!staticCaps || typeof staticCaps !== 'object') return dynamic;
  const merged = structuredClone(dynamic);
  for (const [domain, value] of Object.entries(staticCaps)) {
    if (['schema', 'observed_at', 'ttl_s', 'host', 'os', 'node'].includes(domain)) continue;
    if (value == null) continue;
    if (Array.isArray(value)) { merged[domain] = structuredClone(value); continue; }
    if (typeof value === 'object') {
      merged[domain] = { ...(merged[domain] && typeof merged[domain] === 'object' ? merged[domain] : {}), ...structuredClone(value) };
      for (const entry of Object.values(merged[domain])) {
        if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
          entry.source ??= 'static';
          entry.observed_at ??= atIso(now());
        }
      }
      continue;
    }
    merged[domain] = value;
  }
  merged.static_source = 'file';
  return merged;
}

// --- 汇总 -------------------------------------------------------------------

/**
 * 探测宿主能力 → aec.host-capabilities/v1 对象。
 * @param {object} opts env / fetchImpl / now / platform（默认 process.platform）/ includeNetwork（默认 true）
 */
export async function probeHostCapabilities({ env = process.env, fetchImpl = globalThis.fetch, now = Date.now, includeNetwork = true, platform = process.platform } = {}) {
  const cdpUrl = env.AEC_HCP_CDP_URL || DEFAULT_CDP_URL;
  const observed_at = atIso(now());
  const [cdp, playwright_core, ...egressProbes] = await Promise.all([
    probeCdp(fetchImpl, cdpUrl, now),
    probePlaywrightCore(env, now),
    ...(includeNetwork ? ['mp.weixin.qq.com', 'x.com'].map(h => probeEgress(h, now)) : []),
  ]);
  const egressMap = {};
  for (const e of egressProbes) egressMap[e.host] = e.status;
  // 微信公众号登录态：文件位置由 AEC_WECHAT_MP_CREDENTIAL_FILE 指定（0600 会话文件，
  // 只存引用与过期时间；明文只进 OS keychain/DPAPI —— Phase 0.6 HCV 接管后迁移）。
  const wechatFile = env.AEC_WECHAT_MP_CREDENTIAL_FILE || join(homedir(), '.config', 'aec', 'wechat-mp.session.json');
  const credentials = { wechat_mp: probeCredentialFile(wechatFile, now) };
  const xFile = env.AEC_X_SESSION_FILE || join(homedir(), '.aec-x', 'api_key.txt');
  if (existsSync(xFile)) credentials.x = probeCredentialFile(xFile, now);
  const capabilities = {
    schema: HOST_CAPABILITIES_SCHEMA,
    host: env.COMPUTERNAME || env.HOSTNAME || null,
    os: platform,
    node: process.version,
    observed_at,
    ttl_s: Number(env.AEC_HCP_TTL_S || 300),
    browser: { cdp, playwright_core, executables: probeBrowserExecutables(platform, now) },
    credentials,
    // egress 字符串映射保留（内核与旧消费方兼容）；probes 数组是逐条事实
    //（host/status/observed_at/source[/error]）——"每条带 source/observed_at/status"。
    network: { egress: egressMap, ...(includeNetwork ? { probes: egressProbes } : {}) },
    display: {
      headless: platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY,
      available: platform === 'win32' || platform === 'darwin' || !!env.DISPLAY || !!env.WAYLAND_DISPLAY,
      source: 'derived',
      observed_at,
    },
  };
  const { static: staticCaps, notes } = loadStaticCapabilities(env, now);
  if (notes.length) capabilities.static_notes = notes;
  return mergeStaticCapabilities(capabilities, staticCaps, now);
}

// --- TTL 过期 → stale（T-H1） -------------------------------------------------

/**
 * 快照整体降级 stale：叶子条目 status → stale（stale 不能当 ok，内核同口径），
 * observed_at 保留供审计；egress 字符串值升级为 {status:'stale'} 对象（内核兼容两种形态）。
 * stale 的快照注入 open 后，任何 requires 对账都会如实失败，不会拿旧事实冒充新鲜。
 */
export function markStaleCapabilities(capabilities, { reason = 'ttl_expired' } = {}) {
  if (!capabilities || typeof capabilities !== 'object') return capabilities;
  const marked = structuredClone(capabilities);
  const egress = marked.network?.egress;
  if (egress && typeof egress === 'object') {
    for (const [host, status] of Object.entries(egress)) {
      if (typeof status === 'string') egress[host] = { status: 'stale', stale_reason: reason };
    }
  }
  const walk = (node) => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (!node || typeof node !== 'object') return;
    if (typeof node.status === 'string' && node.status !== 'stale') node.status = 'stale';
    for (const v of Object.values(node)) {
      if (v && typeof v === 'object') walk(v);
    }
  };
  walk(marked);
  marked.stale = true;
  marked.stale_reason = reason;
  return marked;
}

// --- 缓存（进程级，TTL 门控） -------------------------------------------------

let _cache = null; // { capabilities, expires_at_ms }

export function invalidateCapabilityCache() { _cache = null; }

/**
 * 取带缓存的宿主能力快照。AEC_HCP_PROBE=0 → 永不探测，返回 null（旧边端行为）。
 * 缓存过期才重新探测；重探失败时返回**降级为 stale** 的旧快照（T-H1：stale 不能当 ok），
 * 没有旧快照则 null（能力缺失如实上报）。
 * probeImpl 供测试注入（默认真探测）。
 */
export async function getCachedHostCapabilities({ env = process.env, fetchImpl = globalThis.fetch, now = Date.now, probeImpl = probeHostCapabilities } = {}) {
  if (String(env.AEC_HCP_PROBE ?? '1') === '0') return null;
  if (_cache && now() < _cache.expires_at_ms) return _cache.capabilities;
  try {
    const capabilities = await probeImpl({ env, fetchImpl, now });
    const ttl = Math.max(1, Number(capabilities.ttl_s || 300)) * 1000;
    _cache = { capabilities, expires_at_ms: now() + ttl };
    return capabilities;
  } catch {
    return _cache ? markStaleCapabilities(_cache.capabilities, { reason: 'ttl_expired_reprobe_failed' }) : null;
  }
}

/** 供测试注入已知快照（绕过真实探测）。 */
export function setCachedHostCapabilities(capabilities, { ttlMs = 300_000, now = Date.now } = {}) {
  _cache = { capabilities, expires_at_ms: now() + ttlMs };
}
