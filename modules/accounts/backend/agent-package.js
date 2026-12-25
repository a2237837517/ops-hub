import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const PACKAGES = {
  'windows:amd64': { file: 'ops-agent-windows-amd64.zip', ext: 'zip', kind: 'zip' },
  'windows:386': { file: 'ops-agent-windows-386.zip', ext: 'zip', kind: 'zip' },
  'linux:amd64': { file: 'ops-agent-linux-amd64.tar.gz', ext: 'tar.gz', kind: 'tar' },
  'linux:arm64': { file: 'ops-agent-linux-arm64.tar.gz', ext: 'tar.gz', kind: 'tar' },
  'linux:386': { file: 'ops-agent-linux-386.tar.gz', ext: 'tar.gz', kind: 'tar' },
};

const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const PACKAGE_TOKEN_RE = /^[A-Za-z0-9_-]{16,100}$/;

function packageError(status, message, code = '') {
  return Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
}

function targetFor(os, arch) {
  const key = `${String(os || '').trim().toLowerCase()}:${String(arch || '').trim().toLowerCase()}`;
  const def = PACKAGES[key];
  if (!def) throw packageError(400, `不支持的安装包平台: ${os || '-'}/${arch || '-'}`, 'UNSUPPORTED_PACKAGE_TARGET');
  return { os: key.split(':')[0], arch: key.split(':')[1], ...def };
}

async function sourcePackageFile(config, def, logger) {
  const localDir = config.core?.packageSourceDir || config.core?.downloadsDir || '';
  if (localDir) {
    const localFile = path.join(localDir, def.file);
    if (fs.existsSync(localFile) && fs.statSync(localFile).size > 0) return localFile;
    throw packageError(500, `安装包源文件不存在: ${def.file}`, 'PACKAGE_SOURCE_MISSING');
  }
  const cacheDir = path.join(config.dataDir, 'agent-package-sources');
  const cacheFile = path.join(cacheDir, def.file);
  if (fs.existsSync(cacheFile) && fs.statSync(cacheFile).size > 0) return cacheFile;
  const base = String(config.core?.downloadsUrl || '').replace(/\/+$/, '');
  if (!base) throw packageError(500, '未配置安装包下载源 downloadsUrl', 'PACKAGE_SOURCE_MISSING');
  const url = `${base}/${def.file}`;
  let response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(60000) });
  } catch (error) {
    throw packageError(502, `下载安装包源失败: ${error.message}`, 'PACKAGE_SOURCE_FETCH_FAILED');
  }
  if (!response.ok) throw packageError(502, `下载安装包源失败: HTTP ${response.status}`, 'PACKAGE_SOURCE_FETCH_FAILED');
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!buffer.length) throw packageError(502, '安装包源文件为空', 'PACKAGE_SOURCE_FETCH_FAILED');
  fs.mkdirSync(cacheDir, { recursive: true });
  const tmpFile = `${cacheFile}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpFile, buffer, { mode: 0o644 });
  fs.renameSync(tmpFile, cacheFile);
  logger?.info?.(`cached agent package source ${def.file} (${buffer.length} bytes)`);
  return cacheFile;
}

function cleanupExpiredPackages(config) {
  const root = path.join(config.dataDir, 'agent-packages');
  if (!fs.existsSync(root)) return;
  const cutoff = Date.now() - MAX_AGE_MS;
  for (const name of fs.readdirSync(root)) {
    if (!PACKAGE_TOKEN_RE.test(name)) continue;
    const dir = path.join(root, name);
    try {
      const stat = fs.statSync(dir);
      if (stat.isDirectory() && stat.mtimeMs < cutoff) fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

const REPACK_SCRIPT = `
import os, sys, shutil, tempfile, zipfile, tarfile
src, out, cfg, kind = sys.argv[1:5]
with tempfile.TemporaryDirectory() as work:
    if kind == 'zip':
        with zipfile.ZipFile(src) as z:
            z.extractall(work)
        shutil.copy(cfg, os.path.join(work, 'config.json'))
        with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
            for name in sorted(os.listdir(work)):
                full = os.path.join(work, name)
                if os.path.isdir(full):
                    for root, dirs, files in os.walk(full):
                        for f in sorted(files):
                            p = os.path.join(root, f)
                            z.write(p, os.path.relpath(p, work))
                else:
                    z.write(full, name)
    else:
        with tarfile.open(src, 'r:gz') as t:
            t.extractall(work)
        entries = os.listdir(work)
        root = os.path.join(work, entries[0]) if len(entries) == 1 and os.path.isdir(os.path.join(work, entries[0])) else work
        shutil.copy(cfg, os.path.join(root, 'config.json'))
        with tarfile.open(out, 'w:gz') as t:
            if root == work:
                for name in sorted(os.listdir(work)):
                    t.add(os.path.join(work, name), arcname=name)
            else:
                t.add(root, arcname=os.path.basename(root))
`;

export async function createUserAgentPackage(config, { user, issued, os, arch, agentUrl, logger } = {}) {
  const target = targetFor(os, arch);
  const source = await sourcePackageFile(config, target, logger);
  const token = crypto.randomBytes(18).toString('base64url');
  const packagesRoot = path.join(config.dataDir, 'agent-packages');
  fs.mkdirSync(packagesRoot, { recursive: true });
  const outDir = path.join(packagesRoot, token);
  const filename = `ops-agent-${target.os}-${target.arch}-configured.${target.ext}`;
  const outputFile = path.join(outDir, filename);
  const workDir = fs.mkdtempSync(path.join(packagesRoot, 'tmp-'));
  try {
    fs.mkdirSync(outDir, { recursive: true });
    const agentConfig = {
      server: agentUrl || config.core?.agentUrl || '',
      enrollmentToken: issued.token,
      agentToken: '',
      clientId: '',
      name: String(user.username || '').slice(0, 120),
      tags: [`user:${user.username}`],
      spoolDir: '',
      allowedRoots: [],
      maxSpoolMB: -1,
      maxConcurrentJobs: -1,
      maxTransferKBps: 0,
      insecureSkipVerify: false,
      caFile: '',
      proxy: '',
      heartbeatIntervalSec: 15,
      allowPublicTargets: true,
      disableRemoteUpgrade: false,
    };
    const cfgFile = path.join(workDir, 'config.json');
    fs.writeFileSync(cfgFile, JSON.stringify(agentConfig, null, 2), { mode: 0o600 });
    execFileSync('python3', ['-c', REPACK_SCRIPT, source, outputFile, cfgFile, target.kind], {
      stdio: 'pipe',
      timeout: 60000,
    });
    const stat = fs.statSync(outputFile);
    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(outputFile)).digest('hex');
    const expiresAtSec = Number(issued.expiresAtSec) || Math.floor(Date.now() / 1000) + 24 * 60 * 60;
    const meta = {
      token,
      userId: user.id,
      username: user.username,
      os: target.os,
      arch: target.arch,
      filename,
      size: stat.size,
      sha256,
      createdAt: new Date().toISOString(),
      expiresAtSec,
    };
    fs.writeFileSync(path.join(outDir, 'meta.json'), JSON.stringify(meta, null, 2), { mode: 0o600 });
    cleanupExpiredPackages(config);
    return {
      os: target.os,
      arch: target.arch,
      filename,
      size: stat.size,
      sha256,
      downloadPath: `api/downloads/private/${token}/${encodeURIComponent(filename)}`,
      expiresAt: new Date(expiresAtSec * 1000).toISOString(),
      ownerId: user.id,
      name: agentConfig.name,
      tags: agentConfig.tags,
      note: '安装包内已写入 config.json（绑定当前账号），解压后直接运行安装脚本即可。下载链接等同于接入凭据，请勿公开转发。',
    };
  } catch (error) {
    fs.rmSync(outDir, { recursive: true, force: true });
    if (error.status) throw error;
    throw packageError(500, `生成专属安装包失败: ${error.message}`, 'PACKAGE_BUILD_FAILED');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

export function privateAgentPackageFile(config, token, filename) {
  const cleanToken = String(token || '');
  if (!PACKAGE_TOKEN_RE.test(cleanToken)) return null;
  const dir = path.join(config.dataDir, 'agent-packages', cleanToken);
  if (!fs.existsSync(dir)) return null;
  let meta;
  try {
    meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
  } catch {
    return null;
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (!meta || Number(meta.expiresAtSec) <= nowSec) return null;
  if (String(meta.filename || '') !== String(filename || '')) return null;
  const file = path.join(dir, path.basename(String(meta.filename)));
  if (!fs.existsSync(file)) return null;
  return { file, meta, ext: meta.os === 'windows' ? 'zip' : 'tar.gz' };
}
