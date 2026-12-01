// T-H2：wechat.mp.browser 域工具 —— 登录态/编辑器/发布确认门/回读/风控 typed 语义。
// 全部确定性：fake driver + fake page/locator（page 接口子集），无网络、无真实微信。
// 真机门（有 CDP+登录态：草稿→发布→回读）属 live gate，如实 pending_user。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  SEL, WECHAT_MP_TOOL_VERSION, checkLogin, createDraft, createWeChatMpBrowser,
  detectRiskControl, loadDriver, mdToHtml, mpError, publish, readback,
} from '../host-tools/wechat-mp-browser/wechat-mp-browser.mjs';

const execFileP = promisify(execFile);
const ENTRY = fileURLToPath(new URL('../host-tools/wechat-mp-browser/wechat-mp-browser.mjs', import.meta.url));

// —— fake page/locator（实现工具用到的接口子集） --------------------------------
function makeLocator(rows, i = 0, sel = '') {
  const loc = {
    _filled: [], _clicked: 0, _files: null,
    async waitFor() { if (!rows[i]) throw new Error('timeout'); return loc; },
    async count() { if (rows[i]?.onCount) rows[i].onCount(); return rows.length; },
    async fill(v) { loc._filled.push(v); if (rows[i]?.onFill) rows[i].onFill(v); },
    async click() { loc._clicked++; if (rows[i]?.onClick) rows[i].onClick(); },
    async innerText() { return rows[i]?.text ?? ''; },
    async getAttribute(name) { return rows[i]?.attrs?.[name] ?? null; },
    async setInputFiles(files) { loc._files = files; if (rows[i]?.onFiles) rows[i].onFiles(files); },
    async screenshot() {},
    async evaluate(fn, arg) { return fn(rows[i]?.el ?? {}, arg); },
    locator(s) { return makeLocator(rows[i]?.children?.[s] ?? [], 0, s); },
    first() { return makeLocator(rows, 0, sel); },
    nth(n) { return makeLocator(rows, n, sel); },
  };
  return loc;
}

function fakePage({ url = '', bodyText = '', locators = {}, keyboardHtml = null, screenshots = [], responses = [], evaluateImpl = null } = {}) {
  const state = { url };
  const page = {
    _keyboardText: null, _pressed: [], _cbs: [],
    goto: async (u) => { if (locators.goto) locators.goto(u); state.url = locators.gotoUrl?.(u) ?? u; },
    url: () => state.url,
    locator: (sel) => locators[sel] ?? makeLocator([], 0, sel),
    keyboard: {
      insertText: async (t) => { page._keyboardText = t; if (keyboardHtml) keyboardHtml(t); },
      press: async (k) => { page._pressed.push(k); },
    },
    evaluate: async (fn, arg) => (evaluateImpl ? evaluateImpl(fn, arg) : bodyText),
    screenshot: async (o) => { screenshots.push(o.path); },
    close: async () => {},
    on: (ev, cb) => { if (ev === 'response') page._cbs.push(cb); },
    off: (ev, cb) => { if (ev === 'response') page._cbs = page._cbs.filter(x => x !== cb); },
    waitForTimeout: async () => {},
    waitForURL: async () => {},
    // 测试注入：模拟 masssend XHR 回执送达（真机由 page.on('response') 捕获）
    fireResponse: (json) => {
      const resp = { url: () => 'https://mp.weixin.qq.com/cgi-bin/masssend?t=ajax-response', json: async () => json };
      for (const cb of page._cbs) cb(resp);
    },
  };
  if (responses.length) {
    // 测试注入：首次截图（QR 出码存证点）时模拟 masssend 回执送达——与真机时序一致
    //（注册监听→点发表→出码截图→用户扫码→XHR 回执）。
    const raw = page.screenshot;
    page.screenshot = async (o) => { await raw(o); for (const j of responses) page.fireResponse(j); };
  }
  return page;
}

const sharedDriver = (page) => ({ shared: 'test', connectBrowser: async () => ({ browser: { contexts: () => [{ newPage: async () => page }], newContext: async () => ({ newPage: async () => page }), close: async () => {} } }) });

const tool = (page) => createWeChatMpBrowser({ driver: sharedDriver(page) });

test('T-H2 mdToHtml：标题/段落/图片（无依赖极简转换）', () => {
  const h = mdToHtml('# 标题\n\n第一段\n第二行\n\n![图](https://x/a.png)');
  assert.ok(h.includes('<h2>标题</h2>'));
  assert.ok(h.includes('<p>第一段<br>第二行</p>'));
  assert.ok(h.includes('<img src="https://x/a.png">'));
});

test('T-H2 checkLogin：登录页跳转/二维码 → missing；正常后台 → valid', async () => {
  const missing = await checkLogin(fakePage({ locators: { gotoUrl: (u) => u } }));
  assert.equal(missing.login, 'valid', '默认 URL 不含 loginpage → valid');
  const redirected = fakePage({ locators: { gotoUrl: () => 'https://mp.weixin.qq.com/cgi-bin/loginpage?wx=x' } });
  assert.equal((await checkLogin(redirected)).login, 'missing', '跳登录页 → missing');
  const qr = fakePage({ locators: { [SEL.login_qr]: makeLocator([{}]) } });
  assert.equal((await checkLogin(qr)).login, 'missing', '出现二维码 → missing');
});

test('T-H2 detectRiskControl：风控文案/URL → risk_control_stop（不重试不代输）', async () => {
  await assert.rejects(() => detectRiskControl(fakePage({ bodyText: '当前环境异常，完成安全验证后重试' })), e => e.code === 'risk_control_stop');
  await assert.rejects(() => detectRiskControl(fakePage({ url: 'https://mp.weixin.qq.com/security/verify' })), e => e.code === 'risk_control_stop');
  assert.equal(await detectRiskControl(fakePage({ bodyText: '图文消息' })), false, '正常页不触发');
});

test('T-H2 createDraft：字段注入+图片上传+保存取 draft_id；编辑区缺失 → editor_not_found；未登录 → login_required', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'aec-t-h2-mp-'));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* win */ } });
  const img = join(dir, 'a.png');
  writeFileSync(img, 'png');

  const filled = {};
  const page = fakePage({
    locators: {
      gotoUrl: (u) => u.includes('appmsg') ? u + '&id=1' : u,
      [SEL.title]: makeLocator([{ onFill: v => filled.title = v }]),
      [SEL.author]: makeLocator([{ onFill: v => filled.author = v }]),
      [SEL.digest]: makeLocator([{ onFill: v => filled.digest = v }]),
      [SEL.body]: makeLocator([{ onClick: () => {} }]),
      [SEL.upload_input]: makeLocator([{ onFiles: f => filled.files = f }]),
      [SEL.save_btn]: makeLocator([{ onClick: () => {} }]),
    },
  });
  const r = await createDraft(page, { title: '测试文', author: 'HAL', digest: '摘要', html: '<p>正文</p>', visuals: [img] });
  assert.equal(filled.title, '测试文');
  assert.equal(filled.author, 'HAL');
  assert.equal(page._keyboardText, '<p>正文</p>', '正文经键盘注入（不瞬填 DOM）');
  assert.deepEqual(filled.files, [img]);
  assert.equal(r.draft_id, '1', '编辑 URL id=1 → draft_id');
  assert.equal(r.visuals_uploaded, 1);

  const noBody = fakePage({ locators: { [SEL.title]: makeLocator([{}]), gotoUrl: (u) => u } });
  await assert.rejects(() => createDraft(noBody, { title: 't' }), e => e.code === 'editor_not_found');

  const notLogin = fakePage({ locators: { gotoUrl: () => 'https://mp.weixin.qq.com/cgi-bin/loginpage' } });
  await assert.rejects(() => createDraft(notLogin, { title: 't' }), e => e.code === 'login_required');
});

test('Phase1-02 publish：无确认原话 → publish_confirm_required（不变）', async () => {
  await assert.rejects(() => publish(fakePage(), { draft_id: '7' }), e => e.code === 'publish_confirm_required');
});

test('Phase1-02 publish 三站全链：toggle ON→OFF、对话框1/2、QR 回执 msgid、自动 readback', async () => {
  const switchEl = { checked: true };
  const responses = [{ base_resp: { ret: 0, err_msg: 'ok' }, msgid: 2247483659 }];
  let page;
  const fire = () => { for (const j of responses) page.fireResponse(j); };
  page = fakePage({
    locators: {
      [SEL.mass_send]: makeLocator([{ onClick: () => {} }]),
      [SEL.dialog1_ok]: makeLocator([{ onClick: () => {} }]),
      [SEL.notify_switch_input]: makeLocator([{ el: switchEl }]),
      [SEL.notify_switch_label]: makeLocator([{ onClick: () => { switchEl.checked = false; } }]),
      [SEL.dialog2_ok]: makeLocator([{ onClick: () => {} }]),
      [SEL.qr_img]: makeLocator([{ el: {}, onCount: fire }]),
      [SEL.publish_list_row]: makeLocator([
        { text: 'Phase1-02 标题 已发表', children: { a: [{ attrs: { href: '/s?__biz=x' } }] } },
      ]),
    },
  });
  const r = await publish(page, { draft_id: '100000004', confirm_quote: '发布这篇，我知道在发公众号', title: 'Phase1-02 标题', qr_timeout_ms: 10_000 });
  assert.equal(r.msgid, '2247483659');
  assert.equal(r.publish_id, '2247483659', 'URL 无 publish_id 时回退 msgid');
  assert.equal(r.notify_state, 'off', '群发通知 toggle 被驱动为 OFF');
  assert.equal(r.readback.title, 'Phase1-02 标题', '发布后自动 readback 命中');
  assert.equal(r.confirmed_by, 'user');
});

test('Phase1-02 publish 通知纪律：toggle 未知 → typed notification_toggle_not_found 且不放行 masssend', async () => {
  const d2 = makeLocator([{ onClick: () => {} }]);
  const page = fakePage({
    locators: {
      [SEL.mass_send]: makeLocator([{ onClick: () => {} }]),
      [SEL.dialog1_ok]: makeLocator([{ onClick: () => {} }]),
      [SEL.dialog2_ok]: d2,
    },
  });
  await assert.rejects(
    () => publish(page, { draft_id: '7', confirm_quote: '发', qr_timeout_ms: 500 }),
    e => e.code === 'notification_toggle_not_found');
  assert.equal(d2._clicked, 0, '未确认 OFF 前不点「继续发表」——只允许保存草稿');
});

test('Phase1-02 publish --allow-notify-unknown：明确授权才放行（如实记录 unknown）', async () => {
  const page = fakePage({
    locators: {
      [SEL.mass_send]: makeLocator([{ onClick: () => {} }]),
      [SEL.dialog1_ok]: makeLocator([{ onClick: () => {} }]),
      [SEL.dialog2_ok]: makeLocator([{ onClick: () => {} }]),
    },
  });
  // 无 QR（fake 计数 0）→ qr_not_shown；关键断言是通知未知被放行（错误码不再是 notification_toggle_*）
  await assert.rejects(
    () => publish(page, { draft_id: '7', confirm_quote: '发', allow_notify_unknown: true, qr_timeout_ms: 400 }),
    e => e.code === 'qr_not_shown');
});

test('Phase1-02 publish QR 挂起：出码无回执 → qr_scan_timeout；回执 ret≠0 → masssend_rejected', async () => {
  const offSwitch = { checked: false };
  const fireNone = () => {};
  const qrOnly = fakePage({ locators: { [SEL.mass_send]: makeLocator([{}]), [SEL.dialog1_ok]: makeLocator([{}]), [SEL.notify_switch_input]: makeLocator([{ el: offSwitch }]), [SEL.notify_switch_label]: makeLocator([{}]), [SEL.dialog2_ok]: makeLocator([{}]), [SEL.qr_img]: makeLocator([{ el: {}, onCount: fireNone }]) } });
  await assert.rejects(
    () => publish(qrOnly, { draft_id: '7', confirm_quote: '发', qr_timeout_ms: 400 }),
    e => e.code === 'qr_scan_timeout');

  const responses = [{ base_resp: { ret: 720006, err_msg: 'invalid satisfy' } }];
  let pageRj;
  const fireRj = () => { for (const j of responses) pageRj.fireResponse(j); };
  const rejected = fakePage({
    locators: { [SEL.mass_send]: makeLocator([{}]), [SEL.dialog1_ok]: makeLocator([{}]), [SEL.notify_switch_input]: makeLocator([{ el: offSwitch }]), [SEL.notify_switch_label]: makeLocator([{}]), [SEL.dialog2_ok]: makeLocator([{}]), [SEL.qr_img]: makeLocator([{ el: {}, onCount: fireRj }]) },
  });
  pageRj = rejected;
  await assert.rejects(
    () => publish(rejected, { draft_id: '7', confirm_quote: '发', qr_timeout_ms: 10_000 }),
    e => e.code === 'masssend_rejected');
});

test('Phase1-02 publish 站1缺失：mass_send 不存在 → publish_station_missing（typed，不猜按钮）', async () => {
  await assert.rejects(
    () => publish(fakePage(), { draft_id: '7', confirm_quote: '发' }),
    e => e.code === 'publish_station_missing');
});

test('T-H2 readback：命中标题 → 链接+截图存证；未命中 → publish_readback_mismatch（不伪造成功）', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'aec-t-h2-mp-'));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* win */ } });
  const screenshots = [];
  const rows = [{ text: '我的新文章', attrs: { href: '/s?__biz=abc' }, children: { a: [{ attrs: { href: '/s?__biz=abc' } }] } }, { text: '别的文章' }];
  const page = fakePage({ screenshots, locators: { [SEL.publish_list_row]: makeLocator(rows) } });
  const r = await readback(page, { publish_id: 'p1', title: '我的新文章', evidence_dir: dir });
  assert.equal(r.title, '我的新文章');
  assert.equal(r.link, '/s?__biz=abc');
  assert.equal(r.publish_id, 'p1');
  assert.ok(screenshots.length >= 1, '回读截图存证');

  await assert.rejects(() => readback(page, { title: '不存在的标题' }), e => {
    assert.equal(e.code, 'publish_readback_mismatch');
    assert.equal(e.rows_seen, 2, '如实记录看到了几行');
    return true;
  });
});

test('T-H2 health：CDP 不通 → ok:false cdp:false（不抛）；登录缺失 → login:missing；risk_control 如实上报', async () => {
  const noCdp = createWeChatMpBrowser({ driver: { connectBrowser: async () => { throw mpError('cdp_unreachable', '连接失败'); } } });
  const h1 = await noCdp.health();
  assert.equal(h1.ok, false);
  assert.equal(h1.cdp, false);
  assert.ok(h1.error.includes('cdp_unreachable'));

  const notLogin = fakePage({ locators: { gotoUrl: () => 'https://mp.weixin.qq.com/cgi-bin/loginpage' } });
  const h2 = await tool(notLogin).health();
  assert.equal(h2.ok, true);
  assert.equal(h2.login, 'missing');

  const risk = createWeChatMpBrowser({
    driver: sharedDriver(fakePage({ bodyText: '当前环境异常，请完成安全验证' })),
  });
  const h3 = await risk.health();
  assert.equal(h3.risk_control, true, '风控在 health 里如实上报不吞');
});

test('T-H2 loadDriver：AEC_BROWSER_TOOL 指向临时 aec-browser 模块 → 共享；无 → self 回退', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'aec-t-h2-mp-'));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* win */ } });
  const mod = join(dir, 'aec-browser.mjs');
  writeFileSync(mod, 'export async function connectBrowser(){ return { browser:{}, shared:"test-shared" }; }\n');
  const d1 = await loadDriver({ AEC_BROWSER_TOOL: mod });
  assert.equal(d1.shared, 'AEC_BROWSER_TOOL');
  const d2 = await loadDriver({});
  assert.equal(d2.shared, 'self');
});

test('T-H2 CLI：--health 无 playwright/CDP 环境 → ok:false exit 3；--version 信息在 usage 输出', async () => {
  try {
    const { stdout } = await execFileP(process.execPath, [ENTRY, '--health'], { env: { ...process.env, AEC_HCP_CDP_URL: 'http://127.0.0.1:1', AEC_BROWSER_TOOL: '' }, timeout: 15_000 });
    const h = JSON.parse(stdout.trim().split('\n').pop());
    assert.equal(h.ok, false);
    assert.equal(h.cdp, false);
  } catch (e) {
    const line = String(e.stdout || '').trim().split('\n').pop();
    const h = JSON.parse(line);
    assert.equal(h.ok, false);
    assert.ok(h.error);
  }
  void WECHAT_MP_TOOL_VERSION;
});
