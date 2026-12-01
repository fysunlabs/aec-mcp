// Phase 0.6 spike（HTR/HCV）测试：Host MKS v4 迁移可重入、工具 store、凭据 vault、密钥不落盘。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostMksStore, migrateHostMks } from '../src/mks/store.mjs';
import { HostToolStore } from '../src/tools/store.mjs';
import { CredentialVault } from '../src/tools/vault.mjs';

function tempDb(t) {
  const root = mkdtempSync(join(tmpdir(), 'aec-mcp-tools-'));
  t.after(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* win */ } });
  return { root, store: new HostMksStore({ path: join(root, 'host-mks.sqlite'), env: { AEC_MCP_LOCAL_MEMORY: 'node' } }) };
}

test('Host MKS v4：迁移可重入；四张表存在且 host_credential 只存 secret_ref 列', t => {
  const { store } = tempDb(t);
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version >= 4, true, 'v4 已应用');
  // 重入：对同一 db 重复跑迁移 → applied 为空，版本不变
  const again = migrateHostMks(store.db);
  assert.deepEqual(again.applied, [], '重复迁移幂等');
  for (const table of ['host_tool', 'host_tool_binding', 'host_tool_usage', 'host_credential']) {
    assert.ok(store.db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`).get(table), `${table} 存在`);
  }
  const cols = store.db.prepare('PRAGMA table_info(host_credential)').all().map(c => c.name);
  assert.ok(cols.includes('secret_ref'), 'host_credential 有 secret_ref 列');
  assert.equal(cols.includes('plaintext'), false, '没有明文列');
});

function fakeTool(root, name = 'my-tool') {
  const dir = join(root, 'tool-src', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.mjs'), "if (process.argv.includes('--health')) { console.log(JSON.stringify({ ok: true })); }\n", 'utf8');
  return dir;
}

test('HTR：install 默认 dry-run；confirm 落盘+登记；verify 对账；篡改→stale；health 真实探针；remove 只摘一个版本', t => {
  const { root, store } = tempDb(t);
  const tools = new HostToolStore({ db: store.db, env: {}, rootDir: join(root, 'tools') });
  const src = fakeTool(root);
  // dry-run：不写盘、不登记
  const dry = tools.install({ tool_id: 'wechat.mp.browser', version: '1.0.0', sourceDir: src, entrypoint: 'index.mjs' });
  assert.equal(dry.status, 'dry_run');
  assert.equal(existsSync(dry.target.replaceAll('<tools>', tools.root)), false, 'dry-run 不落盘');
  assert.equal(tools.list({ tool_id: 'wechat.mp.browser' }).length, 0);
  // confirm：落盘 + host_tool 行
  const inst = tools.install({ tool_id: 'wechat.mp.browser', version: '1.0.0', sourceDir: src, entrypoint: 'index.mjs', confirm: true });
  assert.equal(inst.status, 'installed');
  assert.ok(existsSync(tools.installDir('wechat.mp.browser', '1.0.0', inst.digest.slice(7))));
  const row = tools.list({ tool_id: 'wechat.mp.browser' })[0];
  assert.equal(row.status, 'installed');
  // verify：digest 一致
  assert.equal(tools.verify({ tool_id: 'wechat.mp.browser', version: '1.0.0' }).ok, true);
  // 篡改 → verify stale
  const dir = tools.installDir('wechat.mp.browser', '1.0.0', inst.digest.slice(7));
  writeFileSync(join(dir, 'index.mjs'), 'tampered', 'utf8');
  const tampered = tools.verify({ tool_id: 'wechat.mp.browser', version: '1.0.0' });
  assert.equal(tampered.ok, false);
  assert.equal(tampered.status, 'stale');
  // 重装恢复 → verify ok + health 真实探针
  tools.install({ tool_id: 'wechat.mp.browser', version: '1.0.0', sourceDir: src, entrypoint: 'index.mjs', confirm: true });
  const health = tools.health({ tool_id: 'wechat.mp.browser', version: '1.0.0' });
  assert.equal(health.health, 'ok');
  assert.equal(health.probe, 'entrypoint');
  // remove dry-run → confirm；其他版本保留（回滚基础）
  const dryRemove = tools.remove({ tool_id: 'wechat.mp.browser', version: '1.0.0' });
  assert.equal(dryRemove.dry_run, true);
  tools.install({ tool_id: 'wechat.mp.browser', version: '1.0.1', sourceDir: src, entrypoint: 'index.mjs', confirm: true });
  tools.remove({ tool_id: 'wechat.mp.browser', version: '1.0.0', confirm: true });
  const after = tools.list({ tool_id: 'wechat.mp.browser' });
  assert.equal(after.find(r => r.version === '1.0.0').status, 'removed');
  assert.equal(after.find(r => r.version === '1.0.1').status, 'installed', '其他版本保留（回滚基础）');
  // 使用事件
  tools.recordUsage({ tool_id: 'wechat.mp.browser', version: '1.0.1', task_kind: 'publish', ok: true, latency_ms: 42 });
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM host_tool_usage').get().n, 1);
});

test('HCV：fake provider 只存 secret_ref；明文不进 DB/日志；未开 ALLOW_FAKE 时锁定', t => {
  const { root, store } = tempDb(t);
  const dbPath = join(root, 'host-mks.sqlite');
  const env = { AEC_VAULT_ALLOW_FAKE: '1', AEC_VAULT_PROVIDER: 'fake' };
  const vault = new CredentialVault({ db: store.db, env });
  const SECRET = 'wechat-cookie-PLAINTEXT-9f2';
  const res = vault.set({ provider: 'wechat_mp', account_id: 'acc_1', slot: 'cookie', plaintext: SECRET, scopes: ['publish'], expires_at: '2026-12-31T00:00:00Z' });
  assert.match(res.secret_ref, /^fake:aec\/acc_1\/cookie$/);
  assert.equal(JSON.stringify(res).includes(SECRET), false, '回执不含明文');
  // DB 行只有 secret_ref；整库字节不含明文
  const row = store.db.prepare("SELECT secret_ref, status, scopes_json FROM host_credential WHERE provider='wechat_mp'").get();
  assert.equal(row.status, 'valid');
  assert.deepEqual(JSON.parse(row.scopes_json), ['publish']);
  const rawDb = readFileSync(dbPath);
  assert.equal(rawDb.includes(Buffer.from(SECRET)), false, '明文不落 DB（铁律）');
  // get 回明文（仅宿主进程内存）
  assert.equal(vault.get({ secret_ref: res.secret_ref }).plaintext, SECRET);
  // status 预检
  assert.equal(vault.status({ provider: 'wechat_mp' }).status, 'valid');
  // 过期 → stale
  store.db.prepare("UPDATE host_credential SET expires_at='2020-01-01T00:00:00Z' WHERE provider='wechat_mp'").run();
  assert.equal(vault.status({ provider: 'wechat_mp' }).status, 'stale');
  // 未开 ALLOW_FAKE：set/get 锁定（fake 绝不静默可用）
  const locked = new CredentialVault({ db: store.db, env: {}, provider: 'fake' });
  assert.throws(() => locked.set({ provider: 'wechat_mp', slot: 'cookie', plaintext: 'x' }), e => e.code === 'fake_provider_locked');
  // 真实 provider 未接线：typed provider_not_configured + remediation
  const real = new CredentialVault({ db: store.db, env: { AEC_VAULT_ALLOW_FAKE: '1', AEC_VAULT_PROVIDER: 'dpapi' }, provider: 'dpapi' });
  assert.throws(() => real.set({ provider: 'wechat_mp', slot: 'cookie', plaintext: 'x' }), e => e.code === 'provider_not_configured');
  // delete → revoked
  assert.equal(vault.delete({ secret_ref: res.secret_ref }).status, 'revoked');
  assert.equal(vault.status({ provider: 'wechat_mp' }).status, 'revoked');
});
