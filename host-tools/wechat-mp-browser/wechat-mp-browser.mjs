#!/usr/bin/env node
// wechat-mp-browser —— 微信公众号后台浏览器适配器（Phase 0 收口 T-H2 完整实现）。
//
// 定位：Host Tool Store 管理的宿主工具 wechat.mp.browser 的 entrypoint。
// 与 X 包 x-browser.mjs 同源（playwright-core + CDP），域逻辑为 mp.weixin.qq.com 后台：
//   1. 登录态：打开后台首页看跳转，未登录 → typed login_required（不代输、不扫码）；
//   2. 编辑器：新建图文 → 标题/作者/摘要/正文（HTML）注入；
//   3. 图片上传：本地文件 → 素材库（禁外链，微信防盗链）；
//   4. 草稿/发布：存草稿（不自动群发）→ 发布确认门（--confirm-quote 非空，confirmed_by=user
//      原话由 AEC 会话保证）→ 提交；
//   5. 回读：发布后打开发布记录校验标题/链接/时间 + 截图存证（补齐 X 包回读纪律）；
//   6. 风控：验证码/滑块/异地/限流 → typed risk_control_stop（立即停、不重试、不换号、不代输）。
//
// 驱动复用：优先 AEC_BROWSER_TOOL 指向的 aec-browser 宿主工具（连接核/typed 错误共用）；
// 未安装时回退自带连接核（同逻辑，byte-compat）。凭据纪律：只读
// AEC_WECHAT_MP_CREDENTIAL_FILE（0600，仅 profile_ref/expires_at 引用），绝不读/写/打印
// 明文 cookie/密码/验证码。
//
// 真机边界（如实标注）：SEL 选择器集中一处，需 T-H2 live gate（有 CDP+登录态：
// 微信草稿→发布→回读）在真实后台校准——本会话无真实微信登录态，该门 pending_user。
//
// CLI 契约（`aec tool health` 调 --health）：
//   node wechat-mp-browser.mjs --health
//   node wechat-mp-browser.mjs draft   --article <md> --visuals <dir> --out publish.json
//   node wechat-mp-browser.mjs publish --draft-id <id> --confirm-quote "<确认原话>" --out publish.json
//   node wechat-mp-browser.mjs readback --publish-id <id> --title <标题> --evidence <dir> --out readback.json
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const WECHAT_MP_TOOL_VERSION = '1.0.0';
const MP_HOME = 'https://mp.weixin.qq.com/';

// —— 选择器集中一处（live gate 校准点；全部 mp.weixin.qq.com 后台） ——
export const SEL = {
  login_qr: '.login__type__container__scan,.qrcode,[class*="login_qrc"]',
  // T-H2 live 校准（2026-12-01，新后台）：可见标题 = .title-editor__input .ProseMirror（#title 是
  // visibility:hidden 的背书字段）；正文 = .view.rich_media_content .ProseMirror；
  // 摘要 = #js_description（旧 #digest 不在）；保存 = 「保存为草稿」按钮（无 id）。
  title: '.title-editor__input .ProseMirror',
  author: '#author',
  digest: '#js_description',
  body: '.view.rich_media_content .ProseMirror',
  upload_input: 'input[type="file"][accept*="image"]',
  save_btn: 'button:has-text("保存为草稿"), #js_save, .weui-desktop-btn_primary:has-text("保存")',
  publish_btn: 'button.mass_send, .tool_area .js_publish, button:has-text("发表")',
  confirm_dialog: '.weui-desktop-dialog_wrp:visible',
  confirm_ok: '.weui-desktop-dialog_wrp:visible .weui-desktop-btn_primary',
  // T-H2 live 校准（2026-12-01）：发表记录页 = appmsgpublish?sub=list，行 = .weui-desktop-block
  //（旧 action=list 已 404，.font_keep/.js_appmsg_item 在新后台不存在）。
  publish_list_row: '.weui-desktop-block',
};

// —— typed 错误（与 aec-browser 驱动词表一致；此处只抛域类） ——
export function mpError(code, message, extra = null) {
  const err = new Error(message);
  err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}

/** 共享驱动装载：AEC_BROWSER_TOOL（aec-browser entrypoint）> 自带连接核。 */
export async function loadDriver(env = process.env) {
  const ref = env.AEC_BROWSER_TOOL;
  if (ref) {
    const spec = /\.(mjs|js)$/.test(ref) ? ref : join(ref, 'aec-browser.mjs');
    try {
      const mod = await import(pathToFileURL(isAbsolute(spec) ? spec : resolve(spec)).href);
      if (typeof mod.connectBrowser === 'function') return { connectBrowser: mod.connectBrowser, shared: 'AEC_BROWSER_TOOL' };
    } catch { /* 落到自带连接核 */ }
  }
  // 自带连接核（与 host-tools/aec-browser/browser-driver.mjs 同逻辑；工具目录独立分发）
  const cdpUrl = env.AEC_HCP_CDP_URL || env.AEC_X_CDP_URL || 'http://127.0.0.1:9222';
  const connectBrowser = async (e, { chromiumImpl = null, timeoutMs = 10_000 } = {}) => {
    const url = (e && (e.AEC_HCP_CDP_URL || e.AEC_X_CDP_URL)) || cdpUrl;
    let chromium = chromiumImpl;
    if (!chromium) {
      const pw = (e || process.env).AEC_PLAYWRIGHT_CORE;
      try { ({ chromium } = pw ? await import(pathToFileURL(pw).href) : await import('playwright-core')); }
      catch { throw mpError('browser_module_missing', 'MODULE_NOT_FOUND:playwright-core（npm i playwright-core 或设 AEC_PLAYWRIGHT_CORE / AEC_BROWSER_TOOL）'); }
    }
    try { return { browser: await chromium.connectOverCDP(url, { timeout: timeoutMs }), cdpUrl: url, shared: chromiumImpl ? 'injected' : 'self' }; }
    catch (err) {
      throw mpError('cdp_unreachable', `连接 ${url} 失败：${String(err?.message || err).slice(0, 160)}`,
        { remediation: '启动 Chrome 带 --remote-debugging-port=9222（独立 profile）后重试' });
    }
  };
  return { connectBrowser, shared: 'self' };
}

function readCredentialRef(env) {
  const p = env.AEC_WECHAT_MP_CREDENTIAL_FILE;
  if (!p || !existsSync(p)) return null;
  try {
    const j = JSON.parse(readFileSync(p, 'utf8'));
    return { profile_ref: j.profile_ref ?? null, expires_at: j.expires_at ?? null };
  } catch { return null; }
}

async function gotoMp(page, url = MP_HOME, timeoutMs = 15_000) {
  try {
    await page.goto(url, { timeout: timeoutMs, waitUntil: 'domcontentloaded' });
  } catch (e) {
    throw mpError('navigation_failed', `打开 ${url} 失败：${String(e?.message || e).slice(0, 160)}`);
  }
  await detectRiskControl(page);
}

/** T-H2 live 校准（2026-12-01）：后台编辑器/发布/发布记录 URL 必须带 token 参数，
 *  否则只渲染页壳（header）不渲染编辑器。从当前页 URL 取 token，缺则先回首页取。 */
async function gotoMpWithToken(page, url, timeoutMs = 15_000) {
  let tok = (safeUrl(page).match(/[?&]token=(\d+)/) || [])[1] ?? null;
  if (!tok) {
    await gotoMp(page, MP_HOME, timeoutMs);
    // token 在客户端重定向后才出现在 URL 上（新 page 从 about:blank 起步）——等它。
    await page.waitForURL(/token=\d+/, { timeout: 15_000 }).catch(() => {});
    tok = (safeUrl(page).match(/[?&]token=(\d+)/) || [])[1] ?? null;
  }
  if (tok && !/[?&]token=/.test(url)) url += (url.includes('?') ? '&' : '?') + 'token=' + tok;
  await gotoMp(page, url, timeoutMs);
}

/** 风控信号：验证码/滑块/异地/限流页 —— 立即 typed 停。 */
export async function detectRiskControl(page) {
  const url = safeUrl(page);
  if (/verify|captcha|security/.test(url)) {
    throw mpError('risk_control_stop', `命中风控页（${url.slice(0, 120)}）：立即停，不重试、不换号、不代输验证码`);
  }
  const text = await pageText(page);
  if (/环境异常|操作过于频繁|请输入验证码|完成安全验证|访问受限/.test(text)) {
    throw mpError('risk_control_stop', `命中风控信号（页面提示/滑块）：立即停，不重试、不换号、不代输验证码`);
  }
  return false;
}

const safeUrl = (page) => { try { return page.url() || ''; } catch { return ''; } };
async function pageText(page) {
  try { return await page.evaluate(() => document.body ? document.body.innerText.slice(0, 4000) : ''); }
  catch { return ''; }
}

/** 登录态检查：后台首页未跳登录页/无二维码 → valid；否则 missing。 */
export async function checkLogin(page) {
  await gotoMp(page);
  const url = safeUrl(page);
  if (/loginpage|scanlogin/.test(url)) return { login: 'missing', url };
  const qr = await count(page, SEL.login_qr);
  if (qr > 0) return { login: 'missing', url };
  return { login: 'valid', url };
}

async function count(page, sel) {
  try { return await page.locator(sel).count(); } catch { return 0; }
}

async function firstLocator(page, sel, { timeout = 8000 } = {}) {
  const loc = page.locator(sel).first();
  try { await loc.waitFor({ state: 'visible', timeout }); return loc; }
  catch { return null; }
}

async function fillIfPresent(page, sel, value, label) {
  const loc = await firstLocator(page, sel);
  if (!loc) throw mpError('editor_not_found', `编辑器字段未找到：${label}（${sel}）——后台 DOM 可能已改版，先人工核对再更新 SEL`);
  await loc.fill('');
  await loc.fill(value).catch(async () => { await loc.fill(String(value)); });
  return loc;
}

/**
 * 建草稿：新建图文 → 标题/作者/摘要/正文注入 → 本地图上传 → 保存。
 * @returns {{ draft_id: string, visuals_uploaded: number, url: string }}
 */
export async function createDraft(page, { title, author = '', digest = '', html = '', visuals = [] }) {
  if (!title || !String(title).trim()) throw mpError('editor_not_found', 'draft 需要 title');
  await gotoMpWithToken(page, MP_HOME + 'cgi-bin/appmsg?t=media/appmsg_edit&action=edit&type=77&lang=zh_CN');
  // T-H2 live 校准（2026-12-01）：编辑器水合 10s+，先等标题字段就绪（30s 上限）再注入。
  if (!await firstLocator(page, SEL.title, { timeout: 30_000 })) {
    throw mpError('editor_not_found', '编辑器未在 30s 内渲染（title 字段未就绪）——后台改版或网络过慢');
  }
  const login = await checkLoginState(page);
  if (login !== 'valid') throw mpError('login_required', '公众号后台未登录：请使用者本人在该 CDP profile 扫码登录后重跑');
  await fillIfPresent(page, SEL.title, String(title), '标题');
  if (author) await fillIfPresent(page, SEL.author, String(author), '作者');
  if (digest) await fillIfPresent(page, SEL.digest, String(digest), '摘要');
  const body = await firstLocator(page, SEL.body);
  if (!body) throw mpError('editor_not_found', '正文编辑区未找到（ProseMirror/ueditor）——先人工核对 SEL');
  await body.click();
  const htmlText = String(html || '');
  const isPm = await body.evaluate(el => el.classList.contains('ProseMirror')).catch(() => false);
  if (isPm) {
    // T-H2 live 校准：ProseMirror 不吃 innerHTML 直改（会被 PM 状态重绘）——走 paste(text/html)。
    await body.evaluate((el, h) => {
      const dt = new DataTransfer();
      dt.setData('text/html', h);
      dt.setData('text/plain', h.replace(/<[^>]+>/g, ' '));
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }, htmlText);
  } else {
    await page.keyboard.insertText
      ? await page.keyboard.insertText(htmlText)
      : await body.evaluate((el, h) => { el.innerHTML = h; }, htmlText);
  }
  let uploaded = 0;
  for (const img of (Array.isArray(visuals) ? visuals : [])) {
    // T-H2 live 校准：file input 常驻隐藏（display:none），visible 等待必失败——按 attached 找。
    const loc = page.locator(SEL.upload_input).first();
    try { await loc.waitFor({ state: 'attached', timeout: 8000 }); } catch {
      throw mpError('upload_failed', `图片上传入口未找到（${img}）；禁止外链，需经素材库本地上传`);
    }
    await loc.setInputFiles([img]);
    uploaded++;
    await page.waitForTimeout(4000);
  }
  const save = await firstLocator(page, SEL.save_btn);
  if (!save) throw mpError('editor_not_found', '保存按钮未找到——先人工核对 SEL');
  await save.click();
  // T-H2 live 校准：新编辑器保存后 URL 带 appmsgid=（SPA 式），等待而非立即读。
  await page.waitForURL(/[?&](?:id|appmsgid)=\d+/, { timeout: 15_000 }).catch(() => {});
  const url = safeUrl(page);
  const m = url.match(/[?&](?:id|appmsgid)=(\d+)/) || '';
  const draft_id = m ? (m[1] ?? null) : null;
  if (!draft_id) throw mpError('editor_not_found', `保存后未取得 draft_id（url=${url.slice(0, 120)}）`);
  return { draft_id, visuals_uploaded: uploaded, url };
}

async function checkLoginState(page) {
  const url = safeUrl(page);
  if (/loginpage|scanlogin/.test(url)) return 'missing';
  if (await count(page, SEL.login_qr) > 0) return 'missing';
  return 'valid';
}

/** 发布：确认门（confirm_quote 非空）→ 提交 → 返回 publish_id。 */
export async function publish(page, { draft_id, confirm_quote }) {
  if (!confirm_quote || !String(confirm_quote).trim()) {
    throw mpError('publish_confirm_required', '发布被拒绝：缺少确认原话（--confirm-quote）。发布必须由用户原话确认（confirmed_by=user），不得静默发布');
  }
  if (!draft_id) throw mpError('editor_not_found', 'publish 需要 draft_id');
  await gotoMpWithToken(page, `${MP_HOME}cgi-bin/appmsg?action=edit&type=77&id=${encodeURIComponent(draft_id)}&appmsgid=${encodeURIComponent(draft_id)}`);
  if (await checkLoginState(page) !== 'valid') throw mpError('login_required', '公众号后台未登录：请使用者本人扫码登录后重跑');
  const btn = await firstLocator(page, SEL.publish_btn);
  if (!btn) throw mpError('editor_not_found', '发布按钮未找到——先人工核对 SEL');
  await btn.click();
  const ok = await firstLocator(page, SEL.confirm_ok, { timeout: 6000 });
  if (!ok) throw mpError('editor_not_found', '发布确认对话框未出现——先人工核对 SEL');
  await ok.click();
  // T-H2 live 校准：提交后等 URL 变化（publish_id 或 appmsgid），旧正则只认 publish_id。
  await page.waitForURL(/[?&](?:publish_id|id|appmsgid)=\w+/, { timeout: 15_000 }).catch(() => {});
  const url = safeUrl(page);
  const publish_id = (url.match(/[?&]publish_id=(\w+)/) || [])[1] ?? String(draft_id);
  return { publish_id, publish_status: 'submitted', confirmed_by: 'user', url };
}

/** 回读：发布记录页校验标题/链接/时间 + 截图存证；找不到 → publish_readback_mismatch。 */
export async function readback(page, { publish_id, title, evidence_dir = null }) {
  await gotoMpWithToken(page, MP_HOME + 'cgi-bin/appmsgpublish?sub=list&begin=0&count=10');
  if (await checkLoginState(page) !== 'valid') throw mpError('login_required', '公众号后台未登录：请使用者本人扫码登录后重跑');
  const rows = page.locator(SEL.publish_list_row);
  const n = await count(page, SEL.publish_list_row);
  let hit = null;
  for (let i = 0; i < n; i++) {
    const row = rows.nth(i);
    // NBSP 归一化：发表记录页标题含 \u00a0，原始 innerText 的 includes 会失配（2026-12-01 真机）。
    const text = (await row.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
    if (title && text.includes(String(title).replace(/\s+/g, ' '))) {
      const link = await row.locator('a').first().getAttribute('href').catch(() => null);
      const status = (text.match(/审核中|已发表|发表成功|发送成功|审核失败|已撤回/) || [])[0] ?? null;
      hit = { title, row_text: text.slice(0, 200), status, link, publish_id: publish_id ?? null };
      break;
    }
  }
  if (!hit) {
    throw mpError('publish_readback_mismatch',
      `回读不匹配：发布记录${n ? ` 前 ${n} 行` : ''}中未找到标题「${title ?? ''}」。不伪造成功，请人工核对发布状态`,
      { publish_id: publish_id ?? null, rows_seen: n });
  }
  if (evidence_dir) {
    mkdirSync(evidence_dir, { recursive: true });
    await page.screenshot({ path: join(evidence_dir, `wechat-mp-readback-${Date.now()}.png`), fullPage: false }).catch(() => {});
  }
  return { ...hit, checked_at: new Date().toISOString() };
}

/** 组装域工具（依赖注入 driver/chromiumImpl 供测试；真机走共享驱动或自带核）。 */
export function createWeChatMpBrowser({ env = process.env, driver = null, chromiumImpl = null } = {}) {
  const connect = driver ?? null;
  async function withPage(fn) {
    const drv = connect || await loadDriver(env);
    const { browser } = await drv.connectBrowser(env, { chromiumImpl: chromiumImpl ?? undefined });
    const ctx = browser.contexts()[0] || (await browser.newContext());
    const page = await ctx.newPage();
    try { return await fn(page); }
    finally { await page.close().catch(() => {}); }
  }
  return {
    version: WECHAT_MP_TOOL_VERSION,
    credential_ref: readCredentialRef(env),
    health: () => withPage(async page => {
      const out = { ok: true, cdp: true, tool: 'wechat.mp.browser', version: WECHAT_MP_TOOL_VERSION, driver: (connect && connect.shared) || 'self' };
      try { Object.assign(out, await checkLogin(page)); }
      catch (e) {
        if (e?.code === 'risk_control_stop') return { ...out, login: 'unknown', risk_control: true };
        out.login = 'missing';
        out.login_probe_error = String(e?.message || e).slice(0, 160);
      }
      return out;
    }).catch(e => ({
      ok: false, cdp: false, tool: 'wechat.mp.browser', version: WECHAT_MP_TOOL_VERSION,
      error: `${e?.code ?? 'unknown'}: ${String(e?.message || e).slice(0, 200)}`,
      ...(e?.remediation ? { remediation: e.remediation } : {}),
    })),
    draft: (args) => withPage(page => createDraft(page, args)),
    publish: (args) => withPage(page => publish(page, args)),
    readback: (args) => withPage(page => readback(page, args)),
  };
}

// —— CLI ----------------------------------------------------------------------
const argOf = (name) => { const i = process.argv.indexOf('--' + name); return i > -1 ? process.argv[i + 1] : undefined; };

/** 极简 md → html（无依赖）：# 标题/段落/图片行，够公众号图文正文注入用。 */
export function mdToHtml(md) {
  return String(md || '').split(/\n{2,}/).map(block => {
    const b = block.trim();
    if (!b) return '';
    if (/^#\s+/m.test(b) && b.startsWith('#')) return `<h2>${b.replace(/^#+\s*/, '')}</h2>`;
    if (/^!\[[^\]]*\]\(([^)]+)\)/.test(b)) return b.replace(/!\[[^\]]*\]\(([^)]+)\)/g, '<img src="$1">');
    return `<p>${b.replaceAll('\n', '<br>')}</p>`;
  }).join('\n');
}

const isMain = process.argv[1] && process.argv[1].endsWith('wechat-mp-browser.mjs');
if (isMain) {
  const tool = createWeChatMpBrowser({ env: process.env });
  const cmd = process.argv[2];
  const out = argOf('out');
  try {
    if (cmd === '--health' || cmd === undefined) {
      const h = await tool.health();
      process.stdout.write(JSON.stringify(h) + '\n');
      process.exit(h.ok && h.login === 'valid' ? 0 : h.ok ? 1 : 3);
    } else if (cmd === 'draft') {
      const article = argOf('article');
      const visuals = argOf('visuals');
      const md = article ? readFileSync(resolve(article), 'utf8') : '';
      const files = visuals && existsSync(resolve(visuals))
        ? readdirSync(resolve(visuals)).filter(f => /\.(png|jpe?g|gif|webp)$/i.test(f)).map(f => resolve(visuals, f))
        : [];
      const r = await tool.draft({ title: argOf('title') || (md.match(/^#\s+(.+)$/m) || [])[1] || '未命名', html: mdToHtml(md), visuals: files });
      if (out) { mkdirSync(resolve(out, '..'), { recursive: true }); writeOut(out, { command: 'draft', ...r }); }
      process.stdout.write(JSON.stringify(r) + '\n');
    } else if (cmd === 'publish') {
      const r = await tool.publish({ draft_id: argOf('draft-id'), confirm_quote: argOf('confirm-quote') });
      if (out) writeOut(out, { command: 'publish', ...r });
      process.stdout.write(JSON.stringify(r) + '\n');
    } else if (cmd === 'readback') {
      const r = await tool.readback({ publish_id: argOf('publish-id'), title: argOf('title'), evidence_dir: argOf('evidence') });
      if (out) writeOut(out, { command: 'readback', ...r });
      process.stdout.write(JSON.stringify(r) + '\n');
    } else {
      process.stdout.write(JSON.stringify({ tool: 'wechat.mp.browser', version: WECHAT_MP_TOOL_VERSION, usage: '--health | draft | publish | readback（见文件头）' }) + '\n');
    }
  } catch (e) {
    process.stdout.write(JSON.stringify({ ok: false, code: e?.code ?? 'unknown', error: String(e?.message || e).slice(0, 300), ...(e?.remediation ? { remediation: e.remediation } : {}) }) + '\n');
    process.exit(4);
  }
}

function writeOut(path, data) {
  mkdirSync(dirname(resolve(path)), { recursive: true });
  writeFileSync(resolve(path), JSON.stringify(data, null, 2) + '\n');
}
