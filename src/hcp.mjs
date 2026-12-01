// Host Capability Plane（HCP）边端探测 —— Phase 0.5 spike（spike/phase0-hcp-20261201）。
//
// 职责边界（§3.1 设计原则）：
//   - 边端负责感知（本机有什么），内核保持 host-agnostic（只做 requires×capabilities 纯比对）。
//   - 能力是事实，不是配置：每条带 source/observed_at/status/ttl；stale/unknown 不能当 ok。
//   - 探测不携带任何凭据；网络探测只做 DNS/TCP 连通性。
//   - 探测结果经 open 的 transport header（x-aec-host-capabilities，base64url JSON）注入，
//     不进 MCP 工具字段、不新增公共 op。
//   - R-001：AEC_HCP_PROBE=0 时完全不探测、不发 header（旧边端行为）。
import { connect } from 'node:net';
import { existsSync, statSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';

export const HOST_CAPABILITIES_SCHEMA = 'aec.host-capabilities/v1';
const DEFAULT_CDP_URL = 'http://127.0.0.1:9222';
const PROBE_TIMEOUT_MS = 1000;

const atIso = (now) => new Date(now).toISOString();

// --- 单项探测 ---------------------------------------------------------------

// browser.cdp：GET {cdp}/json/version，1s 超时。不带任何凭据。
async function probeCdp(fetchImpl, cdpUrl, now) {
  const observed_at = atIso(now());
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
    const res = await fetchImpl(new URL('/json/version', cdpUrl), { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return { status: 'missing', observed_at, error: `HTTP ${res.status}` };
    const body = await res.json().catch(() => ({}));
    return { status: 'ok', observed_at, endpoint: cdpUrl, browser: body.Browser ?? null, webSocket: body.webSocketDebuggerUrl ?? null };
  } catch (e) {
    return { status: 'missing', observed_at, error: String(e?.cause?.code || e?.name || e?.message || 'unreachable') };
  }
}

// browser.playwright_core：尝试 import('playwright-core') / AEC_PLAYWRIGHT_CORE。
async function probePlaywrightCore(env, now) {
  const observed_at = atIso(now());
  const explicit = env.AEC_PLAYWRIGHT_CORE || null;
  try {
    const spec = explicit ? new URL(`file:///${String(explicit).replace(/\\/g, '/')}`).href : 'playwright-core';
    const mod = await import(spec);
    return { status: 'ok', observed_at, version: mod?.version ?? null, path: explicit ?? null };
  } catch (e) {
    return { status: 'missing', observed_at, path: explicit ?? null, error: String(e?.code || e?.message || 'import_failed').slice(0, 120) };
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
    const done = (status, error = null) => { try { socket.destroy(); } catch { /* ignore */ } resolveEgress({ host, status, observed_at, error }); };
    socket.on('connect', () => done('ok'));
    socket.on('timeout', () => done('missing', 'timeout'));
    socket.on('error', (e) => done('missing', String(e.code || e.message).slice(0, 80)));
  });
}

// --- 汇总 -------------------------------------------------------------------

/**
 * 探测宿主能力 → aec.host-capabilities/v1 对象。
 * @param {object} opts env / fetchImpl / now / includeNetwork（默认 true）
 */
export async function probeHostCapabilities({ env = process.env, fetchImpl = globalThis.fetch, now = Date.now, includeNetwork = true } = {}) {
  const cdpUrl = env.AEC_HCP_CDP_URL || DEFAULT_CDP_URL;
  const observed_at = atIso(now());
  const [cdp, playwright_core, ...egress] = await Promise.all([
    probeCdp(fetchImpl, cdpUrl, now),
    probePlaywrightCore(env, now),
    ...(includeNetwork ? ['mp.weixin.qq.com', 'x.com'].map(h => probeEgress(h, now)) : []),
  ]);
  const egressMap = {};
  for (const e of egress) egressMap[e.host] = e.status;
  // 微信公众号登录态：文件位置由 AEC_WECHAT_MP_CREDENTIAL_FILE 指定（0600 会话文件，
  // 只存引用与过期时间；明文只进 OS keychain/DPAPI —— Phase 0.6 HCV 接管后迁移）。
  const wechatFile = env.AEC_WECHAT_MP_CREDENTIAL_FILE || join(homedir(), '.config', 'aec', 'wechat-mp.session.json');
  const credentials = { wechat_mp: probeCredentialFile(wechatFile, now) };
  const xFile = env.AEC_X_SESSION_FILE || join(homedir(), '.aec-x', 'api_key.txt');
  if (existsSync(xFile)) credentials.x = probeCredentialFile(xFile, now);
  return {
    schema: HOST_CAPABILITIES_SCHEMA,
    host: env.COMPUTERNAME || env.HOSTNAME || null,
    os: process.platform,
    node: process.version,
    observed_at,
    ttl_s: Number(env.AEC_HCP_TTL_S || 300),
    browser: { cdp, playwright_core },
    credentials,
    network: { egress: egressMap },
    display: {
      headless: process.platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY,
      available: process.platform === 'win32' || process.platform === 'darwin' || !!env.DISPLAY || !!env.WAYLAND_DISPLAY,
    },
  };
}

// --- 缓存（进程级，TTL 门控） -------------------------------------------------

let _cache = null; // { capabilities, expires_at_ms }

export function invalidateCapabilityCache() { _cache = null; }

/**
 * 取带缓存的宿主能力快照。AEC_HCP_PROBE=0 → 永不探测，返回 null（旧边端行为）。
 * 缓存过期才重新探测；探测失败不抛错，返回上一次快照或 null（能力缺失如实上报）。
 */
export async function getCachedHostCapabilities({ env = process.env, fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  if (String(env.AEC_HCP_PROBE ?? '1') === '0') return null;
  if (_cache && now() < _cache.expires_at_ms) return _cache.capabilities;
  try {
    const capabilities = await probeHostCapabilities({ env, fetchImpl, now });
    const ttl = Math.max(1, Number(capabilities.ttl_s || 300)) * 1000;
    _cache = { capabilities, expires_at_ms: now() + ttl };
    return capabilities;
  } catch {
    return _cache?.capabilities ?? null;
  }
}

/** 供测试注入已知快照（绕过真实探测）。 */
export function setCachedHostCapabilities(capabilities, { ttlMs = 300_000, now = Date.now } = {}) {
  _cache = { capabilities, expires_at_ms: now() + ttlMs };
}
