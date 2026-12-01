// Host Tool Store（Phase 0.6 spike）—— 工具二进制/脚本住在用户侧。
//
// 设计边界（§2 四层资产模型）：
//   - 字节在内容寻址目录 ~/.config/aec/tools/<tool_id>/<version>/<digest>/，不在 DB；
//   - host_tool/host_tool_binding/host_tool_usage 表只存元数据（aec-mcp 唯一写者）；
//   - install 默认 dry-run；真实写入必须 --confirm（不静默自动安装任意代码）；
//   - verify 重算 digest 对账；health 跑 entrypoint --health（超时即 not_ok）；
//   - remove 只摘除一个 <tool_id>@<version>，同工具其他版本目录保留（回滚基础）。
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, cpSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';

const nowIso = () => new Date().toISOString();

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

function listFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, name.name);
      if (name.isDirectory()) walk(p);
      else out.push(p);
    }
  };
  walk(root);
  return out.sort();
}

// 内容 digest：对（相对路径 + 字节）有序拼接后 sha256 —— 移动文件/改路径都会变。
// manifest.json 是安装元数据（digest/entrypoint/时间戳），不参与 payload digest，
// 否则写入 manifest 本身就会改变 digest、verify 永远对不上。
function digestDir(dir) {
  const h = createHash('sha256');
  for (const p of listFiles(dir)) {
    const rel = p.slice(dir.length + 1).replaceAll('\\', '/');
    if (rel === 'manifest.json') continue;
    h.update(rel); h.update('\0'); h.update(readFileSync(p)); h.update('\n');
  }
  return 'sha256:' + h.digest('hex');
}

export class HostToolStore {
  constructor({ db, env = process.env, rootDir = null } = {}) {
    require(db, 'tools_db_required');
    this.db = db;
    this.env = env;
    this.root = rootDir || env.AEC_TOOLS_DIR || join(env.HOME || env.USERPROFILE || homedir(), '.config', 'aec', 'tools');
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
  }

  installDir(toolId, version, digestNoPrefix) { return join(this.root, toolId, version, digestNoPrefix); }

  /** 安装（默认 dry-run）。sourceDir 至少含一个文件；entrypoint 相对 sourceDir。 */
  install({ tool_id, version, sourceDir, kind = 'script', entrypoint = null, platform = process.platform, license = null, publisher = null, confirm = false, metadata = null }) {
    require(tool_id && version, 'tool_ref_required', 'tool_id 与 version 必填');
    require(sourceDir && existsSync(sourceDir), 'tool_source_missing', `sourceDir 不存在：${sourceDir}`);
    const files = listFiles(sourceDir);
    require(files.length > 0, 'tool_source_empty', `sourceDir 没有文件：${sourceDir}`);
    if (entrypoint) require(existsSync(join(sourceDir, entrypoint)), 'tool_entry_missing', `entrypoint 不在 sourceDir 内：${entrypoint}`);
    const digest = digestDir(sourceDir);
    const target = this.installDir(tool_id, version, digest.slice(7));
    const plan = {
      tool_id, version, kind, digest, files: files.length,
      target: target.slice(this.root.length + 1) ? `<tools>/${tool_id}/${version}/${digest.slice(7)}` : target,
      bytes: files.reduce((n, p) => n + 0 + (existsSync(p) ? 0 : 0), 0) + files.map(p => { try { return readFileSync(p).length; } catch { return 0; } }).reduce((a, b) => a + b, 0),
      dry_run: !confirm,
    };
    if (!confirm) return { ...plan, status: 'dry_run', next: '确认无误后带 --confirm 重新执行安装' };
    mkdirSync(target, { recursive: true, mode: 0o700 });
    for (const f of files) {
      const rel = f.slice(sourceDir.length + 1);
      const dst = join(target, rel);
      mkdirSync(dst.slice(0, dst.length - rel.length), { recursive: true, mode: 0o700 });
      cpSync(f, dst);
    }
    writeFileSync(join(target, 'manifest.json'), JSON.stringify({ tool_id, version, kind, digest, entrypoint, platform, installed_at: nowIso(), metadata: metadata ?? {} }, null, 2), { mode: 0o600 });
    const row = {
      tool_id, version, kind, digest, signature: null, source: 'local',
      publisher: publisher ?? null, license: license ?? null, platform, entrypoint,
      status: 'installed', review_status: 'local', installed_at: nowIso(),
      metadata_json: JSON.stringify(metadata ?? {}),
    };
    this.db.prepare(`INSERT INTO host_tool(tool_id,version,kind,digest,signature,source,publisher,license,platform,entrypoint,permissions_json,health_json,status,review_status,installed_at,metadata_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(tool_id,version,digest) DO UPDATE SET status='installed', installed_at=excluded.installed_at`)
      .run(row.tool_id, row.version, row.kind, row.digest, row.signature, row.source, row.publisher, row.license, row.platform, row.entrypoint, '{}', null, row.status, row.review_status, row.installed_at, row.metadata_json);
    return { ...plan, status: 'installed', confirm: true };
  }

  list({ tool_id = null, status = null } = {}) {
    const where = ['1=1']; const args = [];
    if (tool_id) { where.push('tool_id=?'); args.push(tool_id); }
    if (status) { where.push('status=?'); args.push(status); }
    return this.db.prepare(`SELECT tool_id,version,kind,digest,source,platform,entrypoint,status,review_status,installed_at,last_health_at,last_used_at FROM host_tool WHERE ${where.join(' AND ')} ORDER BY tool_id, version`).all(...args);
  }

  /** verify：重算安装目录 digest 与登记值对账（字节漂移/篡改检测）。 */
  verify({ tool_id, version }) {
    const row = this.db.prepare('SELECT * FROM host_tool WHERE tool_id=? AND version=? ORDER BY installed_at DESC LIMIT 1').get(tool_id, version);
    require(row, 'tool_not_found', `未安装 ${tool_id}@${version}`);
    const dir = this.installDir(tool_id, version, String(row.digest).slice(7));
    const onDisk = existsSync(dir) ? digestDir(dir) : null;
    const ok = onDisk === row.digest;
    if (ok) this.db.prepare('UPDATE host_tool SET status=?, last_health_at=? WHERE tool_id=? AND version=? AND digest=?').run('installed', nowIso(), tool_id, version, row.digest);
    else this.db.prepare('UPDATE host_tool SET status=? WHERE tool_id=? AND version=? AND digest=?').run('stale', tool_id, version, row.digest);
    return { tool_id, version, ok, digest: row.digest, on_disk: onDisk, status: ok ? 'installed' : 'stale' };
  }

  /** health：entrypoint 支持 --health 时真实跑一次（5s 超时）；否则只做 verify。 */
  health({ tool_id, version }) {
    const v = this.verify({ tool_id, version });
    if (!v.ok) return { ...v, health: 'not_ok', reason: 'digest_mismatch' };
    const row = this.db.prepare('SELECT entrypoint FROM host_tool WHERE tool_id=? AND version=? AND digest=?').get(tool_id, version, v.digest);
    if (!row?.entrypoint) return { ...v, health: 'ok', probe: 'digest_only' };
    const dir = this.installDir(tool_id, version, String(v.digest).slice(7));
    try {
      const out = execFileSync(process.execPath, [join(dir, row.entrypoint), '--health'], { timeout: 5000, encoding: 'utf8' });
      return { ...v, health: 'ok', probe: 'entrypoint', stdout: out.slice(0, 400) };
    } catch (e) {
      return { ...v, health: 'not_ok', probe: 'entrypoint', error: String(e?.status ?? e?.message).slice(0, 200) };
    }
  }

  /** remove：只摘除一个版本（其他版本目录保留 = 回滚基础）。必须 confirm。 */
  remove({ tool_id, version, confirm = false }) {
    require(tool_id && version, 'tool_ref_required');
    const rows = this.db.prepare('SELECT digest,status FROM host_tool WHERE tool_id=? AND version=?').all(tool_id, version);
    require(rows.length, 'tool_not_found', `未安装 ${tool_id}@${version}`);
    if (!confirm) return { tool_id, version, dry_run: true, versions: rows.length, next: '带 --confirm 真正移除' };
    for (const r of rows) {
      const dir = this.installDir(tool_id, version, String(r.digest).slice(7));
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
      this.db.prepare("UPDATE host_tool SET status='removed' WHERE tool_id=? AND version=? AND digest=?").run(tool_id, version, r.digest);
    }
    return { tool_id, version, status: 'removed', kept_versions: this.list({ tool_id }).filter(r => r.status === 'installed').length };
  }

  /** 使用事件（效用学习入口；不含正文/密钥）。 */
  recordUsage({ tool_id, version, session_id = null, task_kind = null, account_id = null, ok, latency_ms = null, error_code = null, tokens = null }) {
    const usage_id = `utl_${sha256(`${tool_id}@${version}:${nowIso()}:${Math.random()}`).slice(0, 16)}`;
    this.db.prepare('INSERT INTO host_tool_usage(usage_id,tool_id,version,session_id,task_kind,account_id,ok,latency_ms,error_code,tokens,at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(usage_id, tool_id, version, session_id, task_kind, account_id, ok ? 1 : 0, latency_ms, error_code, tokens, nowIso());
    this.db.prepare('UPDATE host_tool SET last_used_at=? WHERE tool_id=? AND version=?').run(nowIso(), tool_id, version);
    return { usage_id };
  }
}

function require(ok, code, message) {
  if (!ok) throw Object.assign(new Error(message), { code });
}
