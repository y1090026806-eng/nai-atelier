#!/usr/bin/env node
'use strict';

/**
 * NAI Atelier 桌面端自检脚本（npm run test:desktop）
 *
 * 1. 测试 desktop/paths.js 的 5 种数据目录解析策略；
 * 2. 测试 server.js 动态端口 bootstrap({ port: 0 }) 与 shutdown(server)；
 * 3. 在临时 DATA_DIR/OUTPUTS_DIR 下启动 Electron 冒烟进程，验证窗口加载与 /api/health。
 *
 * 不读取真实 data/config.json，不访问外网，不消耗额度。
 */

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const { resolveDesktopPaths } = require(path.join(ROOT, 'desktop', 'paths.js'));
const PKG_VERSION = require(path.join(ROOT, 'package.json')).version;

let passed = 0;
let failed = 0;

function check(name, condition, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        body += chunk;
      });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, data: JSON.parse(body) });
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('timeout')));
  });
}

function canConnect(port) {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/api/health`, (res) => {
      res.resume();
      resolve(true);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(1000, () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function runPathTests() {
  console.log('\n[1/3] desktop/paths.js');
  const fakeRoot = path.resolve(os.tmpdir(), 'nai-repo-fake');
  const fakeExe = path.resolve(os.tmpdir(), 'nai-install', 'NAI Atelier.exe');
  const fakeExeDir = path.dirname(fakeExe);
  const fakeUserData = path.resolve(os.tmpdir(), 'nai-userdata');
  const fakePortable = path.resolve(os.tmpdir(), 'nai-portable');

  const envRes = resolveDesktopPaths({
    env: { DATA_DIR: path.join(fakePortable, 'd'), OUTPUTS_DIR: path.join(fakePortable, 'o') },
    isPackaged: true,
    repoRoot: fakeRoot,
    exePath: fakeExe,
    userDataDir: fakeUserData,
  });
  check('env 覆盖优先级最高', envRes.mode === 'env' && envRes.dataDir === path.join(fakePortable, 'd'));

  const devRes = resolveDesktopPaths({
    env: {},
    isPackaged: false,
    repoRoot: fakeRoot,
    exePath: fakeExe,
    userDataDir: fakeUserData,
  });
  check('开发模式使用仓库目录', devRes.mode === 'dev' && devRes.dataDir === path.join(fakeRoot, 'data'));

  const portableEnvRes = resolveDesktopPaths({
    env: { PORTABLE_EXECUTABLE_DIR: fakePortable },
    isPackaged: true,
    repoRoot: fakeRoot,
    exePath: fakeExe,
    userDataDir: fakeUserData,
    isWritableDir: () => true,
  });
  check(
    '便携版使用 PORTABLE_EXECUTABLE_DIR',
    portableEnvRes.mode === 'portable' && portableEnvRes.dataDir === path.join(fakePortable, 'data'),
  );

  const markerRes = resolveDesktopPaths({
    env: {},
    isPackaged: true,
    repoRoot: fakeRoot,
    exePath: fakeExe,
    userDataDir: fakeUserData,
    existsSync: (p) => p === path.join(fakeExeDir, 'portable.txt'),
    isWritableDir: () => true,
  });
  check(
    'portable.txt 触发便携模式',
    markerRes.mode === 'portable' && markerRes.dataDir === path.join(fakeExeDir, 'data'),
  );

  const userDataRes = resolveDesktopPaths({
    env: {},
    isPackaged: true,
    repoRoot: fakeRoot,
    exePath: fakeExe,
    userDataDir: fakeUserData,
    existsSync: () => false,
    isWritableDir: () => false,
  });
  check(
    '安装版回退到 userData',
    userDataRes.mode === 'userData' && userDataRes.dataDir === path.join(fakeUserData, 'data'),
  );
}

async function runServerLifecycleTest() {
  console.log('\n[2/3] server.js bootstrap/shutdown');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nai-atelier-srv-test-'));
  const prevData = process.env.DATA_DIR;
  const prevOut = process.env.OUTPUTS_DIR;
  const prevHost = process.env.HOST;
  process.env.DATA_DIR = path.join(tmpDir, 'data');
  process.env.OUTPUTS_DIR = path.join(tmpDir, 'outputs');
  process.env.HOST = '127.0.0.1';

  const srvMod = require(path.join(ROOT, 'server.js'));
  const server = await srvMod.bootstrap({ host: '127.0.0.1', port: 0 });
  try {
    const addr = server.address();
    const port = addr && typeof addr === 'object' ? addr.port : 0;
    check('动态端口大于 0', port > 0, `port=${port}`);
    const health = await getJson(`http://127.0.0.1:${port}/api/health`);
    check('健康检查返回当前版本', health.status === 200 && health.data?.version === PKG_VERSION);
    const status = srvMod.getRuntimeStatus();
    check('getRuntimeStatus 返回 runningJob 与路径', status.runningJob === false && status.dataDir === process.env.DATA_DIR);
    await srvMod.shutdown(server);
    const stillAlive = await canConnect(port);
    check('shutdown 后端口已释放', !stillAlive);
  } finally {
    await srvMod.shutdown(server).catch(() => {});
    if (prevData === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevData;
    if (prevOut === undefined) delete process.env.OUTPUTS_DIR;
    else process.env.OUTPUTS_DIR = prevOut;
    if (prevHost === undefined) delete process.env.HOST;
    else process.env.HOST = prevHost;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function runElectronSmokeTest() {
  console.log('\n[3/3] Electron 冒烟测试');
  const electronBin = require('electron');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nai-atelier-electron-smoke-'));
  const smokeOut = path.join(tmpDir, 'smoke.json');

  try {
    const result = await new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      const child = spawn(electronBin, [path.join(ROOT, 'desktop', 'main.js')], {
        env: {
          ...process.env,
          NAI_ATELIER_SMOKE_TEST: '1',
          NAI_ATELIER_SMOKE_OUT: smokeOut,
          DATA_DIR: path.join(tmpDir, 'data'),
          OUTPUTS_DIR: path.join(tmpDir, 'outputs'),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
      });
      const timer = setTimeout(() => {
        child.kill();
        resolve({ code: -1, stdout, stderr, timedOut: true });
      }, 30000);
      child.on('exit', (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr, timedOut: false });
      });
    });

    check('Electron 冒烟进程退出码为 0', result.code === 0, `code=${result.code} stderr=${result.stderr.trim().slice(0, 300)}`);
    const exists = fs.existsSync(smokeOut);
    check('生成冒烟结果文件', exists);
    if (exists) {
      const payload = JSON.parse(fs.readFileSync(smokeOut, 'utf8'));
      check('冒烟结果为 ok', payload.ok === true, payload.error || '');
      check('冒烟版本一致', payload.version === PKG_VERSION, `version=${payload.version}`);
      check('冒烟页面标题非空', Boolean(payload.title));
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  await runPathTests();
  await runServerLifecycleTest();
  await runElectronSmokeTest();

  console.log(`\n桌面端自检完成：${passed} 通过，${failed} 失败`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('[test:desktop]', err);
  process.exit(1);
});
