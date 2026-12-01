// aec-browser 宿主自有浏览器驱动（Phase 0 收口 T-H2）—— X/微信/抖音包共用的 CDP/Playwright 连接核。
//
// 定位与边界：
//   - Host Tool Store 管理的宿主工具：aec tool install --source host-tools/aec-browser --confirm，
//     字节内容寻址（~/.config/aec/tools/aec-browser/<version>/<digest>/）。
//   - 自包含：不 import 本仓其他模块（工具目录独立分发），依赖只有运行时的 playwright-core。
//   - 只管「连接 + typed 错误分类」；域名逻辑（登录态/编辑器/风控/回读）归各域工具
//     （wechat.mp.browser 等）。包脚本经 AEC_BROWSER_TOOL 指向本工具 entrypoint 复用；
//     未安装时各包回退自带实现（旧路径 byte-compat）。
//   - 凭据纪律：本模块不读、不存、不打印任何凭据；登录态在宿主 Chrome profile 里。
//   - 内核不执行 loop 步骤（硬约束）——驱动只被宿主工具/包脚本调用。
//
// typed 错误码（与 loop on_error 提示对齐）：
//   browser_module_missing / cdp_unreachable / navigation_failed
//   login_required / risk_control_stop / editor_not_found / upload_failed
//   publish_confirm_required / publish_readback_mismatch

export const BROWSER_DRIVER_VERSION = '1.0.0';

export const ERROR_CODES = [
  'browser_module_missing', 'cdp_unreachable', 'navigation_failed',
  'login_required', 'risk_control_stop', 'editor_not_found', 'upload_failed',
  'publish_confirm_required', 'publish_readback_mismatch',
];

const REMEDIATION = {
  browser_module_missing: '在宿主 Node 环境安装 playwright-core（npm i playwright-core）；或设 AEC_PLAYWRIGHT_CORE 指向其绝对路径；或 aec tool install 安装 aec-browser 工具后设 AEC_BROWSER_TOOL',
  cdp_unreachable: '启动 Chrome/Edge 带 --remote-debugging-port=9222（独立 profile，不要用主 profile），验证：curl http://127.0.0.1:9222/json/version',
  navigation_failed: '确认宿主可访问目标域名（代理/防火墙）；不带凭据先 curl 验证连通性',
};

export function browserError(code, message, extra = null) {
  const err = new Error(message);
  err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}

/** CDP 端点解析：AEC_HCP_CDP_URL > AEC_X_CDP_URL > 默认 9222（与 HCP 探测同源）。 */
export function cdpUrlOf(env = process.env) {
  return env.AEC_HCP_CDP_URL || env.AEC_X_CDP_URL || 'http://127.0.0.1:9222';
}

/**
 * playwright-core 解析：AEC_PLAYWRIGHT_CORE（绝对路径 file URL）> 裸 import。
 * 缺失/路径坏 → typed browser_module_missing（带 remediation）。
 * @returns {{ chromium: object, source: string }}
 */
export async function resolveChromium(env = process.env) {
  const pw = env.AEC_PLAYWRIGHT_CORE;
  if (pw) {
    try {
      const mod = await import(/^[a-zA-Z]:/.test(pw) || pw.startsWith('file:')
        ? new URL(pw.startsWith('file:') ? pw : 'file:///' + pw.replaceAll('\\', '/')).href
        : pw);
      if (!mod.chromium) throw new Error('no chromium export');
      return { chromium: mod.chromium, source: 'AEC_PLAYWRIGHT_CORE' };
    } catch (e) {
      throw browserError('browser_module_missing',
        `AEC_PLAYWRIGHT_CORE 指向的 playwright-core 不可用（${pw}）：${String(e?.message || e).slice(0, 160)}`,
        { remediation: REMEDIATION.browser_module_missing });
    }
  }
  try {
    const mod = await import('playwright-core');
    return { chromium: mod.chromium, source: 'node_modules' };
  } catch {
    throw browserError('browser_module_missing', 'MODULE_NOT_FOUND:playwright-core（宿主未安装浏览器驱动库）',
      { remediation: REMEDIATION.browser_module_missing });
  }
}

/**
 * 连接受控 Chrome（CDP）。不启动浏览器、不关用户浏览器；连接失败 → typed cdp_unreachable。
 * @param {object} env 环境变量（测试注入）
 * @param {{ chromiumImpl?: object, timeoutMs?: number }} opts chromiumImpl 供测试注入
 * @returns {Promise<{ browser: object, cdpUrl: string, source: string }>}
 */
export async function connectBrowser(env = process.env, { chromiumImpl = null, timeoutMs = 10_000 } = {}) {
  const cdpUrl = cdpUrlOf(env);
  const { chromium, source } = chromiumImpl
    ? { chromium: chromiumImpl, source: 'injected' }
    : await resolveChromium(env);
  let browser;
  try {
    browser = await chromium.connectOverCDP(cdpUrl, { timeout: timeoutMs });
  } catch (e) {
    const msg = String(e?.message || e);
    const hint = /Timeout.*exceeded|timed? ?out/i.test(msg) ? `连接 ${cdpUrl} 超时` : `连接 ${cdpUrl} 失败：${msg.slice(0, 160)}`;
    throw browserError('cdp_unreachable', hint,
      { remediation: REMEDIATION.cdp_unreachable, cdp_url: cdpUrl, cause: String(e?.cause?.code || e?.name || '') });
  }
  return { browser, cdpUrl, source };
}

/**
 * 通用健康检查：CDP 可达性 + 可选登录态探针（loginProbe(page) → 'valid'|'missing'|'expired'）。
 * 不导航到任何业务域名（域逻辑归各域工具）；默认 login='unknown'。
 */
export async function browserHealth(env = process.env, { chromiumImpl = null, loginProbe = null, timeoutMs = 10_000 } = {}) {
  try {
    const { browser, cdpUrl, source } = await connectBrowser(env, { chromiumImpl, timeoutMs });
    const out = { ok: true, cdp: true, cdp_url: cdpUrl, driver: BROWSER_DRIVER_VERSION, driver_source: source, login: 'unknown' };
    try {
      if (loginProbe) {
        const ctx = browser.contexts()[0];
        if (!ctx) out.login = 'missing';
        else {
          const page = await ctx.newPage();
          try { out.login = await loginProbe(page) || 'unknown'; }
          finally { await page.close().catch(() => {}); }
        }
      }
    } catch (e) {
      out.login_probe_error = String(e?.message || e).slice(0, 200);
    }
    await browser.close().catch(() => {});
    return out;
  } catch (e) {
    return {
      ok: false, cdp: false, driver: BROWSER_DRIVER_VERSION,
      error: e?.code ? `${e.code}: ${e.message}` : String(e?.message || e).slice(0, 200),
      ...(e?.remediation ? { remediation: e.remediation } : {}),
    };
  }
}

/**
 * 页面生命周期包装：连接 → 取共享 context → 新页 → fn(page) → 关页（不断开浏览器连接）。
 * 供域工具做「一页一事」操作；fn 抛 typed 错误时同样保证关页。
 */
export async function withPage(env, fn, { chromiumImpl = null, timeoutMs = 10_000 } = {}) {
  const { browser } = await connectBrowser(env, { chromiumImpl, timeoutMs });
  const ctx = browser.contexts()[0] || (await browser.newContext());
  const page = await ctx.newPage();
  try {
    return await fn(page);
  } finally {
    await page.close().catch(() => {});
  }
}
