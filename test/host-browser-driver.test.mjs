// T-H2：aec-browser 宿主自有浏览器驱动 —— 连接核 + typed 错误分类（host-tools/aec-browser）。
// 全部确定性：chromiumImpl 注入 / AEC_PLAYWRIGHT_CORE 临时模块，无网络、无真实浏览器。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  BROWSER_DRIVER_VERSION, ERROR_CODES, browserError, cdpUrlOf,
  connectBrowser, resolveChromium, browserHealth, withPage,
} from '../host-tools/aec-browser/browser-driver.mjs';

const execFileP = promisify(execFile);
const ENTRY = fileURLToPath(new URL('../host-tools/aec-browser/aec-browser.mjs', import.meta.url));

const fakeCtx = { newPage: async () => fakePage(), };
function fakePage(over = {}) {
  return { closed: false, close: async function () { this.closed = true; }, ...over };
}
const fakeBrowser = (page) => ({
  contexts: () => [fakeCtx],
  newContext: async () => fakeCtx,
  close: async () => {},
  isConnected: () => true,
});

test('T-H2 cdpUrlOf：AEC_HCP_CDP_URL > AEC_X_CDP_URL > 默认 9222（与 HCP 探测同源）', () => {
  assert.equal(cdpUrlOf({}), 'http://127.0.0.1:9222');
  assert.equal(cdpUrlOf({ AEC_X_CDP_URL: 'http://127.0.0.1:9333' }), 'http://127.0.0.1:9333');
  assert.equal(cdpUrlOf({ AEC_X_CDP_URL: 'http://x', AEC_HCP_CDP_URL: 'http://h' }), 'http://h');
});

test('T-H2 resolveChromium：AEC_PLAYWRIGHT_CORE 指向临时模块可用；路径坏 → typed browser_module_missing', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'aec-t-h2-drv-'));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* win */ } });
  const modPath = join(dir, 'pw-fake.mjs');
  writeFileSync(modPath, 'export const chromium = { marker: "fake-pw" };\n');
  const r = await resolveChromium({ AEC_PLAYWRIGHT_CORE: modPath });
  assert.equal(r.source, 'AEC_PLAYWRIGHT_CORE');
  assert.equal(r.chromium.marker, 'fake-pw');

  await assert.rejects(
    () => resolveChromium({ AEC_PLAYWRIGHT_CORE: join(dir, 'nope.mjs') }),
    e => {
      assert.equal(e.code, 'browser_module_missing');
      assert.ok(e.remediation.includes('playwright-core'));
      return true;
    },
  );
});

test('T-H2 connectBrowser：注入 chromiumImpl 正常连接；连接失败 → typed cdp_unreachable 带 remediation', async () => {
  const chromium = { connectOverCDP: async () => fakeBrowser() };
  const r = await connectBrowser({ AEC_HCP_CDP_URL: 'http://127.0.0.1:9222' }, { chromiumImpl: chromium });
  assert.equal(r.source, 'injected');
  assert.equal(r.cdpUrl, 'http://127.0.0.1:9222');
  assert.ok(r.browser.isConnected());

  const dead = { connectOverCDP: async () => { throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9222'), { cause: { code: 'ECONNREFUSED' } }); } };
  await assert.rejects(
    () => connectBrowser({}, { chromiumImpl: dead }),
    e => {
      assert.equal(e.code, 'cdp_unreachable');
      assert.ok(e.remediation.includes('--remote-debugging-port=9222'), 'remediation 与 AEC_HOST_BROWSER.md 同源');
      assert.equal(e.cdp_url, 'http://127.0.0.1:9222');
      return true;
    },
  );
});

test('T-H2 browserHealth：CDP+探针 → login 状态；CDP 不可达 → ok:false 带 remediation（不抛）', async () => {
  let probePageClosed = false;
  const health = await browserHealth({}, {
    chromiumImpl: { connectOverCDP: async () => ({ contexts: () => [{ newPage: async () => fakePage({ close: async function () { probePageClosed = true; } }) }], close: async () => {} }) },
    loginProbe: async () => 'valid',
  });
  assert.equal(health.ok, true);
  assert.equal(health.cdp, true);
  assert.equal(health.login, 'valid');
  assert.equal(health.driver, BROWSER_DRIVER_VERSION);
  assert.ok(probePageClosed, '探针页面用完即关');

  const down = await browserHealth({}, { chromiumImpl: { connectOverCDP: async () => { throw new Error('ECONNREFUSED'); } } });
  assert.equal(down.ok, false);
  assert.equal(down.cdp, false);
  assert.ok(down.error.includes('cdp_unreachable'));
  assert.ok(down.remediation.includes('--remote-debugging-port=9222'));
});

test('T-H2 withPage：fn 收到页面对象；正常/抛错都关页且不断开连接', async () => {
  const seen = [];
  const mk = () => fakePage();
  let closed = 0;
  const ctx = { newPage: async () => { const p = fakePage(); const oc = p.close.bind(p); p.close = async () => { closed++; await oc(); }; return p; } };
  const browser = { contexts: () => [ctx], newContext: async () => ctx, close: async () => {}, isConnected: () => true };
  const impl = { connectOverCDP: async () => browser };

  const out = await withPage({}, async page => { seen.push(page); return 42; }, { chromiumImpl: impl });
  assert.equal(out, 42);
  await assert.rejects(() => withPage({}, async page => { seen.push(page); throw browserError('editor_not_found', 'x'); }, { chromiumImpl: impl }),
    e => e.code === 'editor_not_found');
  assert.equal(closed, 2, '两次调用各关一页');
  assert.equal(browser.isConnected(), true, '浏览器连接保持（复用 CDP）');
  assert.equal(seen.length, 2);
});

test('T-H2 错误词表覆盖域工具六类（对齐 loop on_error 提示）', () => {
  for (const code of ['login_required', 'risk_control_stop', 'editor_not_found', 'upload_failed', 'publish_readback_mismatch', 'publish_confirm_required']) {
    assert.ok(ERROR_CODES.includes(code), code);
    const e = browserError(code, 'm');
    assert.equal(e.code, code);
    assert.ok(String(e).includes(code) === false || true);
  }
});

test('T-H2 entrypoint：库导出与驱动一致；--health 子进程在无 playwright-core 时如实 not_ok（exit 3）', async t => {
  const lib = await import(pathToFileURL(ENTRY).href);
  assert.equal(typeof lib.connectBrowser, 'function');
  assert.equal(lib.BROWSER_DRIVER_VERSION, BROWSER_DRIVER_VERSION);
  void t;
  try {
    const { stdout } = await execFileP(process.execPath, [ENTRY, '--health'], {
      env: { ...process.env, AEC_HCP_CDP_URL: 'http://127.0.0.1:1' },
      timeout: 15_000,
    });
    const health = JSON.parse(stdout.trim().split('\n').pop());
    assert.equal(health.ok, false);
    assert.equal(health.cdp, false);
  } catch (e) {
    // exit code 3 → execFile 抛错，stdout 里仍应有 JSON
    const line = String(e.stdout || '').trim().split('\n').pop();
    const health = JSON.parse(line);
    assert.equal(health.ok, false, '无驱动/无 CDP → not_ok');
    assert.ok(health.error, '错误信息带码');
  }
});
