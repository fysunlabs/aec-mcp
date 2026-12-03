// Host Credential Vault（Phase 0.6 spike）—— 账号凭据住在 OS keychain，DB 只存引用。
//
// 铁律（§6.2 密钥）：
//   - 明文只进 OS keychain / DPAPI / Keychain / libsecret（或 0600 加密文件）；
//   - host_credential 表只存 secret_ref（keyring:/dpapi:/file: 命名空间）；
//   - 任何日志/回执/导出/测试断言都不得出现明文；本模块 API 不打印 secret。
// spike 交付：adapter 接口 + fake provider（内存态，仅测试/显式 dev）+
// keychain/dpapi/libsecret 占位（未配置时 typed not_configured + remediation）。
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const PROVIDERS = ['fake', 'dpapi', 'keychain', 'libsecret'];

// Windows DPAPI（当前用户作用域）：明文只经 stdin 进入 PowerShell，密文写 0600 文件。
// 命令行不含明文；stdout 用 base64 传回，避免控制台编码损坏二进制/多字节字符。
const DPAPI_PROTECT_PS = [
  '$ErrorActionPreference = "Stop"',
  '$s = [Console]::In.ReadToEnd()',
  '$sec = ConvertTo-SecureString -String $s -AsPlainText -Force',
  '$enc = ConvertFrom-SecureString -SecureString $sec',
  '[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($enc)))',
].join('; ');
const DPAPI_UNPROTECT_PS = [
  '$ErrorActionPreference = "Stop"',
  '$b64 = [Console]::In.ReadToEnd()',
  '$enc = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64))',
  '$sec = ConvertTo-SecureString -String $enc',
  '$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)',
  'try { $p = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }',
  '[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($p)))',
].join('; ');

function powershellExe(env = process.env) {
  if (env.AEC_POWERSHELL) return env.AEC_POWERSHELL;
  return process.platform === 'win32' ? 'powershell.exe' : null;
}

const vaultFileName = (secretRef) => createHash('sha256').update(String(secretRef)).digest('hex') + '.dpapi';

function dpapiProtect(plaintext, env) {
  const exe = powershellExe(env);
  if (process.platform !== 'win32' || !exe) {
    throw Object.assign(new Error('DPAPI 只在 Windows 可用（其他平台请用 keychain/libsecret）'), { code: 'provider_unavailable', provider: 'dpapi' });
  }
  try {
    const out = execFileSync(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', DPAPI_PROTECT_PS],
      { input: plaintext, encoding: 'utf8', timeout: 15000, windowsHide: true });
    return Buffer.from(String(out).trim(), 'base64').toString('utf8');
  } catch (e) {
    throw Object.assign(new Error(`DPAPI 加密失败：${String(e?.message ?? e).slice(0, 160)}`), { code: 'dpapi_protect_failed' });
  }
}

function dpapiUnprotect(cipherText, env) {
  const exe = powershellExe(env);
  if (process.platform !== 'win32' || !exe) {
    throw Object.assign(new Error('DPAPI 只在 Windows 可用'), { code: 'provider_unavailable', provider: 'dpapi' });
  }
  const b64 = Buffer.from(String(cipherText), 'utf8').toString('base64');
  try {
    const out = execFileSync(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', DPAPI_UNPROTECT_PS],
      { input: b64, encoding: 'utf8', timeout: 15000, windowsHide: true });
    return Buffer.from(String(out).trim(), 'base64').toString('utf8');
  } catch (e) {
    throw Object.assign(new Error(`DPAPI 解密失败：${String(e?.message ?? e).slice(0, 160)}`), { code: 'dpapi_unprotect_failed' });
  }
}

export class CredentialVault {
  constructor({ db, env = process.env, provider = null, fakeStore = null, now = () => new Date().toISOString() } = {}) {
    if (!db) throw Object.assign(new Error('vault 需要 db（node:sqlite）'), { code: 'vault_db_required' });
    this.db = db;
    this.env = env;
    this.now = now;
    const chosen = provider || env.AEC_VAULT_PROVIDER || null;
    this.providerName = PROVIDERS.includes(chosen) ? chosen
      : (process.platform === 'win32' ? 'dpapi' : process.platform === 'darwin' ? 'keychain' : 'libsecret');
    this.fake = fakeStore ?? new Map(); // 仅 fake provider 使用；进程内内存态，永不落盘
    this.vaultDir = env.AEC_VAULT_DIR || join(env.HOME || env.USERPROFILE || homedir(), '.config', 'aec', 'vault');
  }

  dpapiPath(secret_ref) { return join(this.vaultDir, vaultFileName(secret_ref)); }

  /** 解析 secret_ref 前缀 → provider。 */
  static ref(provider, account_id, slot) {
    return `${provider}:aec/${account_id ?? '_'}/${slot}`;
  }

  /** 写入明文 → keychain；DB 只登记 secret_ref/状态/过期。返回值不含明文。 */
  set({ provider, account_id = null, tenant_id = null, user_id = null, slot = 'cookie', plaintext, scopes = [], expires_at = null }) {
    if (typeof plaintext !== 'string' || !plaintext.length) throw Object.assign(new Error('plaintext required'), { code: 'secret_missing' });
    if (this.providerName === 'fake' && String(this.env.AEC_VAULT_ALLOW_FAKE ?? '') !== '1') {
      throw Object.assign(new Error('fake provider 仅限测试：设 AEC_VAULT_ALLOW_FAKE=1 才可用（绝不用于真实凭据）'), { code: 'fake_provider_locked' });
    }
    const secret_ref = CredentialVault.ref(this.providerName, account_id, slot);
    if (this.providerName === 'fake') this.fake.set(secret_ref, plaintext);
    else if (this.providerName === 'dpapi') {
      const cipherText = dpapiProtect(plaintext, this.env);
      mkdirSync(this.vaultDir, { recursive: true, mode: 0o700 });
      writeFileSync(this.dpapiPath(secret_ref), cipherText, { encoding: 'utf8', mode: 0o600 });
    } else throw Object.assign(new Error(
      `${this.providerName} provider 未接线：本 spike 只交付 adapter 接口与 fake provider（测试用）。真实凭据请继续放 OS keychain，并把 secret_ref 登记进来（Phase 0.6 T0-3 正式工单）`
    ), { code: 'provider_not_configured', remediation: 'aec tool 命令不动凭据；用宿主 keychain 工具写入后，把 secret_ref 交给 aec_local.describe(aspect="credentials") 可见' });
    const credential_id = `cred_${randomUUID().slice(0, 12)}`;
    const observed_at = this.now();
    this.db.prepare(`INSERT INTO host_credential(credential_id,provider,account_id,tenant_id,user_id,slot,secret_ref,scopes_json,status,observed_at,expires_at,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(provider, account_id, slot) DO UPDATE SET
        secret_ref=excluded.secret_ref, scopes_json=excluded.scopes_json, status='valid',
        observed_at=excluded.observed_at, expires_at=excluded.expires_at, updated_at=excluded.updated_at`)
      .run(credential_id, provider, account_id, tenant_id, user_id, slot, secret_ref, JSON.stringify(scopes), 'valid', observed_at, expires_at, observed_at, observed_at);
    const row = this.db.prepare('SELECT credential_id FROM host_credential WHERE provider=? AND (account_id IS ? OR account_id=?) AND slot=?').get(provider, account_id, account_id, slot);
    return { credential_id: row?.credential_id ?? credential_id, provider, slot, secret_ref, status: 'valid' };
  }

  /** 取明文（只在宿主进程内存中出现；调用方不得打印）。 */
  get({ secret_ref }) {
    if (this.providerName === 'fake') {
      if (String(this.env.AEC_VAULT_ALLOW_FAKE ?? '') !== '1') throw Object.assign(new Error('fake provider 仅限测试'), { code: 'fake_provider_locked' });
      if (!this.fake.has(secret_ref)) throw Object.assign(new Error(`secret_ref 未登记：${secret_ref}`), { code: 'secret_not_found' });
      return { secret_ref, plaintext: this.fake.get(secret_ref) };
    }
    if (this.providerName === 'dpapi') {
      const file = this.dpapiPath(secret_ref);
      if (!existsSync(file)) throw Object.assign(new Error(`secret_ref 未登记：${secret_ref}`), { code: 'secret_not_found' });
      return { secret_ref, plaintext: dpapiUnprotect(readFileSync(file, 'utf8'), this.env) };
    }
    throw Object.assign(new Error(`${this.providerName} provider 未接线（同 set）`), { code: 'provider_not_configured' });
  }

  delete({ secret_ref }) {
    if (this.providerName === 'fake') {
      if (String(this.env.AEC_VAULT_ALLOW_FAKE ?? '') !== '1') throw Object.assign(new Error('fake provider 仅限测试'), { code: 'fake_provider_locked' });
      this.fake.delete(secret_ref);
      this.db.prepare("UPDATE host_credential SET status='revoked', updated_at=? WHERE secret_ref=?").run(this.now(), secret_ref);
      return { secret_ref, status: 'revoked' };
    }
    if (this.providerName === 'dpapi') {
      rmSync(this.dpapiPath(secret_ref), { force: true });
      this.db.prepare("UPDATE host_credential SET status='revoked', updated_at=? WHERE secret_ref=?").run(this.now(), secret_ref);
      return { secret_ref, status: 'revoked' };
    }
    throw Object.assign(new Error(`${this.providerName} provider 未接线（同 set）`), { code: 'provider_not_configured' });
  }

  /** 元数据列表（无明文；secret_ref 本身只是引用）。 */
  list({ provider = null, status = null } = {}) {
    const where = ['1=1']; const args = [];
    if (provider) { where.push('provider=?'); args.push(provider); }
    if (status) { where.push('status=?'); args.push(status); }
    return this.db.prepare(`SELECT credential_id,provider,account_id,tenant_id,user_id,slot,secret_ref,scopes_json,status,observed_at,expires_at,last_used_at FROM host_credential WHERE ${where.join(' AND ')} ORDER BY provider, slot`).all(...args)
      .map(r => ({ ...r, scopes: JSON.parse(r.scopes_json || '[]'), scopes_json: undefined }));
  }

  /** 过期/失效预检（供 HCP credentials.<provider> 状态与 open 预检使用；不读明文）。 */
  status({ provider, slot = 'cookie' } = {}) {
    const rows = this.list({ provider });
    const hit = rows.find(r => r.slot === slot) ?? rows[0] ?? null;
    if (!hit) return { status: 'missing' };
    // revoked/unbound 是终态，优先于过期判定（撤销的凭据不会"过期变回有效"）。
    if (hit.status === 'revoked' || hit.status === 'unbound') return { status: hit.status, credential_id: hit.credential_id, expires_at: hit.expires_at ?? null, secret_ref: hit.secret_ref };
    const expired = hit.expires_at ? Date.parse(hit.expires_at) <= Date.parse(this.now()) : false;
    return { status: expired ? 'stale' : hit.status, credential_id: hit.credential_id, expires_at: hit.expires_at ?? null, secret_ref: hit.secret_ref };
  }
}
