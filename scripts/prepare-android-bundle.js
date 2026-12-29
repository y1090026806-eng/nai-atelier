#!/usr/bin/env node
'use strict';

/**
 * 构建 Android 内嵌 Node 运行包（app-bundle.zip + bundle-version.txt）。
 *
 * - 仅复制运行时必需文件：server.js / lib / routes / public / package.json / package-lock.json
 * - 在干净临时目录执行 `npm ci --omit=dev --ignore-scripts`，不包含 electron / devDependencies
 * - 内置安全审计：发现 data/config.json、outputs/、desktop/、electron 立即失败退出
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execSync } = require('node:child_process');
const AdmZip = require('adm-zip');

const ROOT = path.resolve(__dirname, '..');
const ASSETS_DIR = path.join(ROOT, 'android', 'app', 'src', 'main', 'assets');
const OUT_ZIP = path.join(ASSETS_DIR, 'app-bundle.zip');
const OUT_VERSION = path.join(ASSETS_DIR, 'bundle-version.txt');
const OUT_COMMIT = path.join(ASSETS_DIR, 'bundle-commit.txt');
const OUT_NATIVE_HASH = path.join(ASSETS_DIR, 'native-hash.txt');

function computeGitCommit() {
  if (process.env.GITHUB_SHA && /^[0-9a-f]{7,40}$/i.test(process.env.GITHUB_SHA.trim())) {
    return process.env.GITHUB_SHA.trim();
  }
  try {
    return execSync('git rev-parse HEAD', { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString('utf8')
      .trim() || 'dev';
  } catch {
    return 'dev';
  }
}

function hashFileOrDir(hash, targetPath, relPrefix) {
  if (!fs.existsSync(targetPath)) return;
  const stat = fs.statSync(targetPath);
  if (stat.isDirectory()) {
    const entries = fs.readdirSync(targetPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === 'libnode') continue;
      hashFileOrDir(hash, path.join(targetPath, entry.name), `${relPrefix}/${entry.name}`);
    }
  } else if (stat.isFile()) {
    hash.update(relPrefix);
    hash.update('\n');
    hash.update(fs.readFileSync(targetPath));
    hash.update('\n');
  }
}

function computeNativeHash() {
  const hash = crypto.createHash('sha256');
  hashFileOrDir(hash, path.join(ROOT, 'android', 'app', 'src', 'main', 'java'), 'java');
  hashFileOrDir(hash, path.join(ROOT, 'android', 'app', 'src', 'main', 'cpp'), 'cpp');
  hashFileOrDir(hash, path.join(ROOT, 'android', 'app', 'build.gradle.kts'), 'build.gradle.kts');
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    hash.update('deps:');
    hash.update(JSON.stringify(pkg.dependencies || {}));
  } catch {
    // ignore
  }
  return hash.digest('hex').slice(0, 12);
}

const COPY_ITEMS = [
  'server.js',
  'lib',
  'routes',
  'public',
  'package.json',
  'package-lock.json',
];

const ENTRY_SCRIPT = `'use strict';

const fs = require('node:fs');
const path = require('node:path');

process.on('uncaughtException', (err) => {
  console.error('[android-entry] uncaughtException:', err && err.stack ? err.stack : err);
});

process.on('unhandledRejection', (reason) => {
  console.error('[android-entry] unhandledRejection:', reason && reason.stack ? reason.stack : reason);
});

async function main() {
  const dataDir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');
  const outputsDir = process.env.OUTPUTS_DIR ? path.resolve(process.env.OUTPUTS_DIR) : path.join(__dirname, 'outputs');
  const host = process.env.HOST || '127.0.0.1';
  const port = Number.parseInt(process.env.PORT, 10) || 31800;

  process.env.DATA_DIR = dataDir;
  process.env.OUTPUTS_DIR = outputsDir;
  process.env.HOST = host;
  process.env.PORT = String(port);

  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(outputsDir, { recursive: true });

  console.log('[android-entry] Node ' + process.version + ' arch=' + process.arch + ' platform=' + process.platform);
  console.log('[android-entry] DATA_DIR=' + dataDir);
  console.log('[android-entry] OUTPUTS_DIR=' + outputsDir);

  const serverMod = require('./server.js');
  const server = await serverMod.bootstrap({ host, port });
  const addr = server.address();
  const actualPort = addr && typeof addr === 'object' ? addr.port : port;
  console.log('[android-entry] READY http://' + host + ':' + actualPort);
}

main().catch((err) => {
  console.error('[android-entry] FATAL:', err && err.stack ? err.stack : err);
  process.exit(1);
});
`;

function copyRecursive(src, dest) {
  fs.cpSync(src, dest, { recursive: true });
}

function addDirToZip(zip, baseDir, currentDir = baseDir) {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const fullPath = path.join(currentDir, entry.name);
    const relPath = path.relative(baseDir, fullPath).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      addDirToZip(zip, baseDir, fullPath);
    } else if (entry.isFile()) {
      const zipDir = path.posix.dirname(relPath);
      zip.addLocalFile(fullPath, zipDir === '.' ? '' : zipDir, entry.name);
    }
  }
}

function auditZip(zipPath) {
  const zip = new AdmZip(zipPath);
  const entries = zip.getEntries().map((e) => e.entryName.replace(/\\/g, '/'));
  const forbidden = entries.filter((name) => {
    const lower = name.toLowerCase();
    return (
      lower.startsWith('data/') ||
      lower === 'data' ||
      lower.startsWith('outputs/') ||
      lower === 'outputs' ||
      lower.startsWith('desktop/') ||
      lower.startsWith('dist/') ||
      lower.startsWith('scripts/') ||
      lower.startsWith('node_modules/electron/') ||
      lower.startsWith('node_modules/electron-builder/') ||
      lower.includes('/data/config.json')
    );
  });
  if (forbidden.length > 0) {
    throw new Error(`安全审计失败，bundle 中发现禁止文件：\n${forbidden.slice(0, 20).join('\n')}`);
  }
  if (!entries.includes('android-entry.js') || !entries.includes('server.js')) {
    throw new Error('bundle 缺少 android-entry.js 或 server.js');
  }
  return entries.length;
}

function main() {
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nai-atelier-android-bundle-'));
  try {
    console.log(`[android:bundle] staging in ${stageDir}`);
    for (const item of COPY_ITEMS) {
      const src = path.join(ROOT, item);
      if (!fs.existsSync(src)) {
        throw new Error(`缺少必需文件或目录：${item}`);
      }
      copyRecursive(src, path.join(stageDir, item));
    }

    fs.writeFileSync(path.join(stageDir, 'android-entry.js'), ENTRY_SCRIPT, 'utf8');

    console.log('[android:bundle] installing production dependencies (npm ci --omit=dev --ignore-scripts)...');
    execSync('npm ci --omit=dev --ignore-scripts', {
      cwd: stageDir,
      stdio: 'inherit',
    });

    fs.mkdirSync(ASSETS_DIR, { recursive: true });
    const zip = new AdmZip();
    addDirToZip(zip, stageDir);
    zip.writeZip(OUT_ZIP);

    const entryCount = auditZip(OUT_ZIP);
    const buffer = fs.readFileSync(OUT_ZIP);
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const commitSha = computeGitCommit();
    const nativeHash = computeNativeHash();
    fs.writeFileSync(OUT_VERSION, `${sha256}\n`, 'utf8');
    fs.writeFileSync(OUT_COMMIT, `${commitSha}\n`, 'utf8');
    fs.writeFileSync(OUT_NATIVE_HASH, `${nativeHash}\n`, 'utf8');

    const sizeMb = (buffer.length / 1024 / 1024).toFixed(2);
    console.log(
      `[android:bundle] OK ${OUT_ZIP} (${sizeMb} MB, ${entryCount} files, sha256=${sha256.slice(0, 12)}, commit=${commitSha.slice(0, 7)}, native=${nativeHash})`,
    );
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

main();
