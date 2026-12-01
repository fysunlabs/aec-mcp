// T-H1（Phase 0 收口）：多平台 probe + AEC_HOST_CAPABILITIES_FILE 静态合并 + stale 语义。
// 覆盖：win32/darwin/linux 三平台模拟；0600 纪律（win32 权限位伪值豁免）；
// TTL 过期重探失败 → 快照降级 stale；Windows 真机真实探测（只断言形态，不断言网络结果）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  probeHostCapabilities, loadStaticCapabilities, markStaleCapabilities,
  getCachedHostCapabilities, invalidateCapabilityCache, setCachedHostCapabilities,
} from '../src/hcp.mjs';

const failingFetch = async () => { throw Object.assign(new Error('down'), { cause: { code: 'ECONNREFUSED' } }); };
const fixedNow = () => 1733000000000;

test('T-H1 三平台模拟：win32/darwin/linux 的 display 与浏览器安装探测；每条带 source/observed_at/status', async () => {
  for (const platform of ['win32', 'darwin', 'linux']) {
    const caps = await probeHostCapabilities({ env: {}, fetchImpl: failingFetch, now: fixedNow, includeNetwork: false, platform });
    assert.equal(caps.os, platform, `${platform} 快照 os 正确`);
    assert.ok(caps.browser.executables && typeof caps.browser.executables === 'object', `${platform} 探测浏览器安装`);
    for (const [name, e] of Object.entries(caps.browser.executables)) {
      assert.ok(['installed', 'missing'].includes(e.status), `${platform}/${name} 状态只报事实`);
      assert.equal(e.source, 'fs');
      assert.ok(e.observed_at);
    }
    assert.equal(caps.display.source, 'derived');
    assert.ok(caps.display.observed_at);
    assert.equal(caps.browser.cdp.source, 'http');
    assert.equal(caps.browser.playwright_core.source, 'import');
    assert.equal(caps.credentials.wechat_mp.source, 'file');
    assert.ok(caps.browser.cdp.observed_at);
  }
  const linux = await probeHostCapabilities({ env: {}, fetchImpl: failingFetch, now: fixedNow, includeNetwork: false, platform: 'linux' });
  assert.equal(linux.display.headless, true, 'linux 无 DISPLAY/WAYLAND → headless');
  const win = await probeHostCapabilities({ env: {}, fetchImpl: failingFetch, now: fixedNow, includeNetwork: false, platform: 'win32' });
  assert.equal(win.display.headless, false, 'win32 永远非 headless');
  assert.equal(win.display.available, true, 'win32 有桌面');
  const mac = await probeHostCapabilities({ env: {}, fetchImpl: failingFetch, now: fixedNow, includeNetwork: false, platform: 'darwin' });
  assert.equal(mac.display.available, true, 'darwin 有桌面');
  // includeNetwork=false：probes 数组缺席（未探测即 unknown，内核侧同口径），egress 映射为空
  assert.equal(linux.network.egress && Object.keys(linux.network.egress).length, 0);
  assert.equal(linux.network.probes, undefined);
});

test('T-H1 静态合并：AEC_HOST_CAPABILITIES_FILE 覆盖探测（运维事实 > 探测猜测）', async t => {
  const root = mkdtempSync(join(tmpdir(), 'aec-hcp-static-'));
  t.after(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* win */ } });
  const file = join(root, 'host-capabilities.json');
  writeFileSync(file, JSON.stringify({
    browser: { cdp: { status: 'ok', endpoint: 'http://127.0.0.1:9222' } },
    tools: [{ capability: 'wechat.mp.browser', status: 'installed', tool_id: 'wechat-mp-browser@1.0.0' }],
  }));
  if (process.platform !== 'win32') chmodSync(file, 0o600);
  const caps = await probeHostCapabilities({ env: { AEC_HOST_CAPABILITIES_FILE: file }, fetchImpl: failingFetch, now: fixedNow, includeNetwork: false, platform: 'win32' });
  assert.equal(caps.browser.cdp.status, 'ok', '静态 cdp 覆盖探测的 missing');
  assert.equal(caps.browser.cdp.source, 'static', '静态条目标 source=static');
  assert.ok(caps.browser.cdp.observed_at);
  assert.equal(caps.static_source, 'file');
  assert.deepEqual(caps.tools, [{ capability: 'wechat.mp.browser', status: 'installed', tool_id: 'wechat-mp-browser@1.0.0' }], '数组域整体替换');
  // schema/observed_at 等元数据域不被静态文件覆盖
  assert.equal(caps.schema, 'aec.host-capabilities/v1');
  // 未设文件 → 无 notes 无合并
  const plain = await probeHostCapabilities({ env: {}, fetchImpl: failingFetch, now: fixedNow, includeNetwork: false, platform: 'win32' });
  assert.equal(plain.static_source, undefined);
  assert.equal(plain.browser.cdp.status, 'missing');
  // posix 权限过宽 → 拒绝加载（fail-closed）；win32 权限位伪值，跳过该断言
  if (process.platform !== 'win32') {
    chmodSync(file, 0o644);
    const rejected = await probeHostCapabilities({ env: { AEC_HOST_CAPABILITIES_FILE: file }, fetchImpl: failingFetch, now: fixedNow, includeNetwork: false, platform: 'linux' });
    assert.equal(rejected.browser.cdp.status, 'missing', '0644 静态文件被拒绝');
    assert.ok((rejected.static_notes || []).some(n => n.includes('权限过宽')));
  } else {
    const checked = loadStaticCapabilities({ AEC_HOST_CAPABILITIES_FILE: file });
    assert.ok(checked.static, 'win32 上不做 mode 检查（438 伪差），合法文件照常加载');
  }
});

test('T-H1 stale：TTL 过期且重探失败 → 快照整体降级 stale（stale 不能当 ok）', async t => {
  invalidateCapabilityCache();
  t.after(() => invalidateCapabilityCache());
  const caps = await probeHostCapabilities({ env: {}, fetchImpl: failingFetch, now: fixedNow, includeNetwork: false, platform: 'win32' });
  setCachedHostCapabilities(caps, { ttlMs: 1000, now: fixedNow });
  const later = () => fixedNow() + 5000;
  const stale = await getCachedHostCapabilities({ env: {}, fetchImpl: failingFetch, now: later, probeImpl: async () => { throw new Error('probe down'); } });
  assert.equal(stale.stale, true, '顶层 stale 标记');
  assert.equal(stale.stale_reason, 'ttl_expired_reprobe_failed');
  assert.equal(stale.browser.cdp.status, 'stale', '叶子条目降级 stale');
  assert.equal(stale.credentials.wechat_mp.status, 'stale');
  // egress 字符串值同样降级（对象形态，内核兼容）
  const marked = markStaleCapabilities({
    schema: 'aec.host-capabilities/v1',
    network: { egress: { 'x.com': 'ok' } },
    browser: { cdp: { status: 'ok' } },
    tools: [{ capability: 'x', status: 'installed' }],
  });
  assert.equal(marked.network.egress['x.com'].status, 'stale');
  assert.equal(marked.browser.cdp.status, 'stale');
  // 数组元素（tools 条目）同样降级
  assert.equal(marked.tools[0].status, 'stale');
});

test('T-H1 Windows 真机：真实探测（CDP/凭据/网络/静态全链）产出合法快照', async () => {
  const caps = await probeHostCapabilities({ env: {}, includeNetwork: true });
  assert.equal(caps.schema, 'aec.host-capabilities/v1');
  assert.equal(caps.os, process.platform, '真机 os=当前平台（本机 win32）');
  assert.ok(caps.host === null || typeof caps.host === 'string');
  assert.ok(caps.observed_at);
  assert.ok(caps.ttl_s >= 1);
  assert.ok(['ok', 'missing'].includes(caps.browser.cdp.status), 'CDP 只报事实（本机多半无 9222 → missing）');
  assert.ok(caps.browser.playwright_core.status === 'ok' || caps.browser.playwright_core.status === 'missing');
  assert.ok(caps.network.egress && 'mp.weixin.qq.com' in caps.network.egress, 'egress 映射含目标域');
  assert.ok(Array.isArray(caps.network.probes) && caps.network.probes.length === 2, 'probes 数组逐条事实');
  for (const p of caps.network.probes) {
    assert.ok(p.host && p.observed_at && p.source === 'tcp');
    assert.ok(['ok', 'missing'].includes(p.status));
  }
});
