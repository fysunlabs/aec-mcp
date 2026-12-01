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

export const WECHAT_MP_TOOL_VERSION = '1.1.0';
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
  // Phase 1（Phase1-02，T-H2 §发表三步/封面配方 编码）：发表链逐站选择器。
  // 真机校准（2026-12-01 probe）：对话框容器是 .weui-desktop-dialog__wrp（双下划线，
  // 旧 SEL 单下划线从未真机命中）；主按钮都在 .weui-desktop-dialog__ft。
  // 对话框1「发表（群发通知…）」主按钮 = 发表；对话框2「已开启群发通知…」主按钮 = 继续发表。
  mass_send: 'button.mass_send',
  dialog_visible: '.weui-desktop-dialog__wrp:visible',
  dialog1_ok: '.weui-desktop-dialog__wrp:visible .weui-desktop-dialog__ft .weui-desktop-btn_primary:has-text("发表")',
  dialog2_ok: '.weui-desktop-dialog__wrp:visible .weui-desktop-dialog__ft .weui-desktop-btn_primary:has-text("继续发表")',
  // 群发通知 toggle（用户偏好 OFF）：真机校准——对话框1 内控制组 .mass_send__notify
  //（label 文案「群发通知」在 weui-desktop-form__label，与开关是兄弟节点，文本锚定不可靠；
  // 控制组类名是唯一稳定锚点）。点 label（input display:none，点 input 不可点），
  // 状态读 .weui-desktop-switch__input.checked。找不到 → typed notification_toggle_not_found。
  notify_switch_label: '.weui-desktop-dialog__wrp:visible .mass_send__notify .weui-desktop-switch',
  notify_switch_input: '.weui-desktop-dialog__wrp:visible .mass_send__notify .weui-desktop-switch__input',
  // 微信验证扫码框：T-H2 live 校准——容器是旧式 .dialog_wrp.ui-draggable（不在
  // .weui-desktop-dialog__wrp），全文档 img[src*=qrcode] 扫描首轮即捕获。
  qr_img: '.dialog_wrp.ui-draggable img[src*="qrcode"], .qrcode_scan img[src*="qrcode"], img.qrcode.js_qrcode, img[src*="safeqrcode"]',
  // 封面（T-H2 §封面配方，真机已验证有效）：正文选图触发 → Vue 组件链 → coverDialog 确认。
  cover_from_content: '.js_selectCoverFromContent',
  cover_confirm_btn: '.weui-desktop-dialog_wrp:visible .weui-desktop-btn_primary:has-text("确认"), .cover_dialog_area .js_ok, .dialog_wrp button:has-text("确认")',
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
 * 封面（T-H2 §封面配方，真机已验证有效，Phase1-02 编码进 adapter）：
 * ① `jQuery('.js_selectCoverFromContent').first().trigger('click')`；
 * ② 遍历 `#vue_app`.__vue__ 组件树：mp-image-content.selectImg(0) →
 *    mp-image-dialog.stepChange(2) → initCropperInfo() → ok()；
 * ③ 根 coverDialog（mp-cover-dialog）打开，其「确认」= sure()（仅 $emit）——
 *    点真实「确认」按钮，按钮缺失时回退根组件 sure()；
 * ④ 保存草稿后 `appmsg?action=list_ex` 复核 has_cover（verifyHasCover）。
 * 任一步骤 DOM 缺失 → cover:'skipped' + reason（如实，不伪造；require_cover 时 fail-closed）。
 */
export async function setCoverFromContent(page) {
  // 真机校准（2026-12-01，draft 100000013）：.js_selectCoverFromContent 是隐藏模板
  //（3 个槽位 display:none）——Playwright visible 等待必失败；按 T-H2 §封面配方原义
  // 用 jQuery .trigger('click')（对隐藏元素同样派发 handler）。
  const clicked = await page.evaluate(() => {
    const el = document.querySelector('.js_selectCoverFromContent');
    if (!el) return { ok: false, reason: 'cover_trigger_not_found' };
    const jq = window.jQuery || window.$;
    if (!jq) return { ok: false, reason: 'jquery_missing' };
    jq(el).first().trigger('click');
    return { ok: true };
  });
  if (!clicked.ok) return { cover: 'skipped', reason: clicked.reason };
  await page.waitForTimeout(1500);
  const walked = await page.evaluate(() => {
    const root = document.querySelector('#vue_app') && document.querySelector('#vue_app').__vue__;
    if (!root) return { ok: false, reason: 'vue_app_missing' };
    const find = name => {
      const stack = [root];
      while (stack.length) {
        const v = stack.shift();
        if (v && v.$options && v.$options.name === name) return v;
        if (v && v.$children && v.$children.length) stack.push(...v.$children);
      }
      return null;
    };
    const img = find('mp-image-content');
    if (!img) return { ok: false, reason: 'mp-image-content-missing' };
    img.selectImg(0);
    const dlg = find('mp-image-dialog');
    if (!dlg) return { ok: false, reason: 'mp-image-dialog-missing' };
    dlg.stepChange(2);
    if (typeof dlg.initCropperInfo === 'function') dlg.initCropperInfo();
    if (typeof dlg.ok === 'function') dlg.ok();
    return { ok: true };
  });
  if (!walked.ok) return { cover: 'skipped', reason: walked.reason };
  await page.waitForTimeout(1500);
  // coverDialog（mp-cover-dialog）的「确认」= sure()（仅 $emit）——优先点真实「确认」
  // 按钮（可见则点之），不可见时 jQuery trigger 兜底，最后回退根组件 sure()。
  const confirmed = await page.evaluate(() => {
    const jq = window.jQuery || window.$;
    const btn = [...document.querySelectorAll('.weui-desktop-dialog__wrp button, .dialog_wrp button')]
      .filter(d => d.offsetParent !== null || getComputedStyle(d).display !== 'none')
      .find(b => /^(确认|确 定|好)$/.test((b.innerText || '').trim()));
    if (btn) { btn.click(); return { how: 'real-button' }; }
    const anyBtn = document.querySelector('.weui-desktop-dialog__wrp button.weui-desktop-btn_primary, .dialog_wrp button.weui-desktop-btn_primary');
    if (anyBtn && jq) { jq(anyBtn).trigger('click'); return { how: 'jq-trigger' }; }
    const root = document.querySelector('#vue_app') && document.querySelector('#vue_app').__vue__;
    const find = name => {
      const stack = [root];
      while (stack.length) {
        const v = stack.shift();
        if (v && v.$options && v.$options.name === name) return v;
        if (v && v.$children && v.$children.length) stack.push(...v.$children);
      }
      return null;
    };
    const cover = find('mp-cover-dialog');
    if (cover && typeof cover.sure === 'function') { cover.sure(); return { how: 'root-sure' }; }
    return { how: null };
  });
  if (!confirmed.how) return { cover: 'skipped', reason: 'cover_confirm_missing' };
  await page.waitForTimeout(1000);
  return { cover: 'set', reason: null, confirm: confirmed.how };
}

/** has_cover 复核（保存草稿后走 appmsg?action=list_ex）。真机校准（2026-12-01，
 *  draft 100000013）：字段名是 `cover`（mmbiz URL，非空即有封面），无 has_cover 布尔。
 *  JSON 端点 best-effort——解析失败 → has_cover:'unknown'（不伪造，require-cover 时 fail-closed）。 */
export async function verifyHasCover(page, draft_id) {
  try {
    return await page.evaluate(async id => {
      const token = (window.location.search.match(/[?&]token=(\d+)/) || [])[1] ?? '';
      const res = await fetch(`/cgi-bin/appmsg?action=list_ex&type=77&lang=zh_CN&begin=0&count=10&token=${token}&f=json&ajax=1`, { credentials: 'include' });
      const j = await res.json();
      const list = j.app_msg_list || j.appmsg_info || [];
      const item = list.find(x => String(x.appmsgid ?? x.app_id ?? '') === String(id));
      if (!item) return { has_cover: 'unknown', detail: 'draft_not_in_list' };
      const coverUrl = item.cover || item.cover_url || '';
      return { has_cover: Boolean(coverUrl), cover: coverUrl };
    }, draft_id);
  } catch (e) {
    return { has_cover: 'unknown', detail: String(e?.message || e).slice(0, 120) };
  }
}

/**
 * 建草稿：新建图文 → 标题/作者/摘要/正文注入 → 本地图上传 → 封面（Vue 链）→ 保存。
 * @returns {{ draft_id: string, visuals_uploaded: number, url: string, cover: object }}
 */
export async function createDraft(page, { title, author = '', digest = '', html = '', visuals = [], require_cover = false }) {
  if (!title || !String(title).trim()) throw mpError('editor_not_found', 'draft 需要 title');
  await gotoMpWithToken(page, MP_HOME + 'cgi-bin/appmsg?t=media/appmsg_edit&action=edit&type=77&lang=zh_CN');
  // 登录态先行（Phase1-02 调序）：未登录时编辑器根本不会渲染——先 typed login_required，
  // 不让调用方等 30s 渲染超时。
  const login = await checkLoginState(page);
  if (login !== 'valid') throw mpError('login_required', '公众号后台未登录：请使用者本人在该 CDP profile 扫码登录后重跑');
  // T-H2 live 校准（2026-12-01）：编辑器水合 10s+，先等标题字段就绪（30s 上限）再注入。
  if (!await firstLocator(page, SEL.title, { timeout: 30_000 })) {
    throw mpError('editor_not_found', '编辑器未在 30s 内渲染（title 字段未就绪）——后台改版或网络过慢');
  }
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
  // Phase1-02 封面（真机校准 2026-12-01，draft 100000013）：.js_selectCoverFromContent
  // 只在重开的编辑页渲染（首次创建页不出现）——封面链在保存取 id 后重开编辑页驱动。
  let coverInfo = { cover: 'none', reason: 'no_visuals' };
  if (uploaded > 0) {
    await gotoMpWithToken(page, `${MP_HOME}cgi-bin/appmsg?action=edit&type=77&id=${encodeURIComponent(draft_id)}&appmsgid=${encodeURIComponent(draft_id)}`);
    if (await firstLocator(page, SEL.title, { timeout: 30_000 })) {
      coverInfo = await setCoverFromContent(page);
      if (coverInfo.cover === 'set') {
        const save2 = await firstLocator(page, SEL.save_btn);
        if (save2) {
          await save2.click();
          await page.waitForTimeout(2000);
        } else coverInfo = { ...coverInfo, save2: 'save_btn_missing' };
      }
    } else coverInfo = { cover: 'skipped', reason: 'reopen_editor_not_ready' };
    if (coverInfo.cover !== 'set' && require_cover) {
      throw mpError('cover_not_set', `封面未设置：${coverInfo.reason}——require_cover 下不返回成功（1.1.0 包要求 has_cover）`, coverInfo);
    }
  }
  // has_cover 复核（list_ex JSON；unknown 不硬失败，回执如实带出）。
  const coverCheck = uploaded > 0 ? await verifyHasCover(page, draft_id) : { has_cover: 'none' };
  return { draft_id, visuals_uploaded: uploaded, url, cover: { ...coverInfo, ...coverCheck } };
}

async function checkLoginState(page) {
  const url = safeUrl(page);
  if (/loginpage|scanlogin/.test(url)) return 'missing';
  if (await count(page, SEL.login_qr) > 0) return 'missing';
  return 'valid';
}

/**
 * 群发通知 toggle（真机校准 2026-12-01）：对话框1 控制组 .mass_send__notify 内的
 * weui-desktop-switch——点 label（input display:none），状态读 __input.checked。
 * 命中且 ON → 点击 OFF → 复核；控制组不存在 → { state:'unknown' }（调用方 typed）。
 */
export async function driveNotifyOff(page) {
  const inputLoc = page.locator(SEL.notify_switch_input).first();
  let before = null;
  try { await inputLoc.waitFor({ state: 'visible', timeout: 3000 }); } catch { /* 不存在即 unknown */ }
  if (await inputLoc.count() > 0) {
    before = await inputLoc.evaluate(el => el.checked).catch(() => null);
  }
  if (before == null) return { state: 'unknown', sel: SEL.notify_switch_label };
  if (before === false) return { state: 'already_off', sel: SEL.notify_switch_label, before: false, after: false };
  const labelLoc = page.locator(SEL.notify_switch_label).first();
  await labelLoc.click();
  await page.waitForTimeout(500);
  const after = await inputLoc.evaluate(el => el.checked).catch(() => null);
  if (after === false) return { state: 'off', sel: SEL.notify_switch_label, before: true, after: false };
  return { state: 'undriven', sel: SEL.notify_switch_label, before, after };
}

/**
 * 发布（Phase1-02 编码 T-H2 真机链）：确认门 → mass_send → 对话框1「发表」（先驱动
 * 群发通知 toggle OFF，用户偏好）→ 对话框2「继续发表」→ 微信验证 QR 全文档扫描 +
 * 挂起等扫码（超时 typed qr_scan_timeout）→ masssend 回执（msgid）→ 自动 readback。
 *
 * 通知纪律（Phase 1.5 口径）：toggle 找不到/驱动不了 → typed notification_toggle_not_found /
 * notification_toggle_undriven，且【不放行 masssend】——用户偏好 OFF 且无法确认时只允许
 * 保存草稿；--allow-notify-unknown（用户明确授权）才继续并如实记录 notify_state。
 *
 * @returns {{ publish_id, msgid, notify_state, notify_sel, qr_wait_ms, readback }}
 */
export async function publish(page, { draft_id, confirm_quote, allow_notify_unknown = false, qr_timeout_ms = 300_000, title = null, evidence_dir = null }) {
  if (!confirm_quote || !String(confirm_quote).trim()) {
    throw mpError('publish_confirm_required', '发布被拒绝：缺少确认原话（--confirm-quote）。发布必须由用户原话确认（confirmed_by=user），不得静默发布');
  }
  if (!draft_id) throw mpError('editor_not_found', 'publish 需要 draft_id');
  await gotoMpWithToken(page, `${MP_HOME}cgi-bin/appmsg?action=edit&type=77&id=${encodeURIComponent(draft_id)}&appmsgid=${encodeURIComponent(draft_id)}`);
  if (await checkLoginState(page) !== 'valid') throw mpError('login_required', '公众号后台未登录：请使用者本人扫码登录后重跑');

  // 站1：mass_send（T-H2 live 校准：button.mass_send）
  const send = await firstLocator(page, SEL.mass_send);
  if (!send) throw mpError('publish_station_missing', `发表站1失败：${SEL.mass_send} 未找到——后台 DOM 可能已改版，先人工核对 SEL`);
  // masssend XHR 回执监听（T-H2：POST /cgi-bin/masssend?t=ajax-response → {base_resp:{ret,err_msg},msgid}）
  let masssend = null;
  let notifyResult = { state: 'not_probed' };
  const onResp = typeof page.on === 'function' ? r => {
    try {
      if (!/masssend|ajax-response/.test(r.url() || '')) return;
      r.json?.().then?.(j => { if (j && (j.msgid || j.base_resp)) masssend = j; }).catch(() => {});
    } catch { /* 尽力捕获 */ }
  } : null;
  if (onResp) page.on('response', onResp);
  try {
    await send.click();

    // 站2：对话框1「发表（群发通知…）」——先驱动群发通知 OFF（用户偏好），再点「发表」
    const d1 = await firstLocator(page, SEL.dialog1_ok, { timeout: 8000 });
    if (!d1) throw mpError('publish_station_missing', '发表站2失败：对话框1「发表」未出现——先人工核对 SEL');
    notifyResult = await driveNotifyOff(page);
    if (notifyResult.state === 'unknown') {
      if (!allow_notify_unknown) {
        throw mpError('notification_toggle_not_found',
          '群发通知 toggle 未定位（T-H2 两轮 DOM 探查同此）：用户偏好 OFF 且无法确认——按纪律不放行 masssend，只允许保存草稿。'
          + '如用户明确接受通知状态未知，加 --allow-notify-unknown 重跑（回执会如实记录 notify_state=unknown）',
          { notify_state: 'unknown' });
      }
    } else if (notifyResult.state === 'undriven') {
      throw mpError('notification_toggle_undriven',
        `群发通知 toggle 命中（${notifyResult.sel}）但点击后未变为 OFF：不放行 masssend，先人工核对`, notifyResult);
    }
    await d1.click();

    // 站3：对话框2「已开启群发通知…」→「继续发表」
    const d2 = await firstLocator(page, SEL.dialog2_ok, { timeout: 8000 });
    if (!d2) throw mpError('publish_station_missing', '发表站3失败：对话框2「继续发表」未出现——先人工核对 SEL');
    await d2.click();

    // 站4：微信验证 QR——全文档扫描（容器 .dialog_wrp.ui-draggable，不在 weui-desktop），出码挂起等扫码
    const t0 = Date.now();
    let qrSeen = false;
    while (Date.now() - t0 < qr_timeout_ms) {
      const n = await count(page, SEL.qr_img);
      if (n > 0) {
        qrSeen = true;
        if (evidence_dir) {
          mkdirSync(evidence_dir, { recursive: true });
          await page.screenshot({ path: join(evidence_dir, `wechat-mp-qr-${Date.now()}.png`), fullPage: false }).catch(() => {});
        }
      }
      if (masssend) break;                                   // 服务端回执（ok 或错误码——跳出后统一判定）
      if (qrSeen && n === 0) break;                          // QR 消失（扫码完成页刷新）
      await page.waitForTimeout(2000);
    }
    if (!masssend) {
      throw mpError(qrSeen ? 'qr_scan_timeout' : 'qr_not_shown',
        qrSeen ? `微信验证码已出码但 ${Math.round((Date.now() - t0) / 1000)}s 内未等到扫码回执（msgid）：不伪造成功`
               : '微信验证码未出现（发表链未到扫码站）——先人工核对 SEL/流程',
        { waited_ms: Date.now() - t0 });
    }
  } finally {
    if (onResp && typeof page.off === 'function') page.off('response', onResp);
  }
  const ret = masssend.base_resp?.ret;
  if (ret != null && Number(ret) !== 0) {
    throw mpError('masssend_rejected', `masssend 回执非 ok：ret=${ret} err_msg=${masssend.base_resp?.err_msg ?? ''}——不伪造成功`, { masssend });
  }
  const msgid = String(masssend.msgid);
  // T-H2 live 校准回退：URL 变化兜底取 publish_id
  await page.waitForURL(/[?&](?:publish_id|id|appmsgid)=\w+/, { timeout: 15_000 }).catch(() => {});
  const url = safeUrl(page);
  const publish_id = (url.match(/[?&]publish_id=(\w+)/) || [])[1] ?? msgid;
  // Phase1-02：发布后自动 readback（标题给定时）；没标题 → 如实 skipped
  let rb = { readback: 'skipped_no_title' };
  if (title) {
    try { rb = { readback: await readback(page, { publish_id: msgid, title, evidence_dir }) }; }
    catch (e) { rb = { readback: { error: e?.code ?? 'readback_failed', message: String(e?.message || e).slice(0, 200) } }; }
  }
  return { publish_id, msgid, publish_status: 'submitted', confirmed_by: 'user', notify_state: notifyResult.state, notify_sel: notifyResult.sel ?? null, url, ...rb };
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
      const r = await tool.draft({ title: argOf('title') || (md.match(/^#\s+(.+)$/m) || [])[1] || '未命名', html: mdToHtml(md), visuals: files, require_cover: process.argv.includes('--require-cover') });
      if (out) { mkdirSync(resolve(out, '..'), { recursive: true }); writeOut(out, { command: 'draft', ...r }); }
      process.stdout.write(JSON.stringify(r) + '\n');
      process.exit(0); // T-H2 教训：readback/发布后页面与 CDP 连接会挂住进程——回执落盘后显式收尾
    } else if (cmd === 'publish') {
      // Phase1-02：发表三站 + 通知 toggle OFF + QR 挂起 + 自动 readback（--title 给定时）。
      // 通知纪律：toggle 未知默认拒发（typed notification_toggle_not_found）；
      // --allow-notify-unknown = 用户明确授权「接受通知状态未知」时放行并如实记录。
      const r = await tool.publish({
        draft_id: argOf('draft-id'), confirm_quote: argOf('confirm-quote'),
        title: argOf('title') || null, evidence_dir: argOf('evidence') || null,
        allow_notify_unknown: process.argv.includes('--allow-notify-unknown'),
        qr_timeout_ms: Number(argOf('qr-timeout-ms') || 300_000),
      });
      if (out) writeOut(out, { command: 'publish', ...r });
      process.stdout.write(JSON.stringify(r) + '\n');
      process.exit(0);
    } else if (cmd === 'readback') {
      const r = await tool.readback({ publish_id: argOf('publish-id'), title: argOf('title'), evidence_dir: argOf('evidence') });
      if (out) writeOut(out, { command: 'readback', ...r });
      process.stdout.write(JSON.stringify(r) + '\n');
      process.exit(0);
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
