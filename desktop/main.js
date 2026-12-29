'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {
  app,
  BrowserWindow,
  Menu,
  Tray,
  dialog,
  ipcMain,
  nativeImage,
  shell,
  Notification,
} = require('electron');

const { resolveDesktopPaths } = require('./paths');

const REPO_ROOT = path.resolve(__dirname, '..');
const ICON_PATH = path.join(REPO_ROOT, 'nai-atelier.ico');
const PKG_VERSION = require(path.join(REPO_ROOT, 'package.json')).version;
const IS_SMOKE_TEST = process.env.NAI_ATELIER_SMOKE_TEST === '1';
const SMOKE_OUT_PATH = process.env.NAI_ATELIER_SMOKE_OUT || '';

const DEFAULT_DESKTOP_PORT = 31800;

let mainWindow = null;
let tray = null;
let httpServer = null;
let serverModule = null;
let runtimeInfo = null;
let isQuitting = false;
let hasShownTrayTip = false;
let shutdownPromise = null;

function writeSmokeResult(payload) {
  const line = `[desktop-smoke] ${payload.ok ? 'OK' : 'FAIL'} ${JSON.stringify(payload)}`;
  if (payload.ok) {
    console.log(line);
  } else {
    console.error(line);
  }
  if (SMOKE_OUT_PATH) {
    try {
      fs.mkdirSync(path.dirname(path.resolve(SMOKE_OUT_PATH)), { recursive: true });
      fs.writeFileSync(SMOKE_OUT_PATH, JSON.stringify(payload, null, 2), 'utf8');
    } catch {
      // 忽略写入失败，退出码仍会反映结果
    }
  }
}

function fetchHealth(url) {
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
    req.setTimeout(5000, () => {
      req.destroy(new Error('health check timeout'));
    });
  });
}

function getAppIcon() {
  if (fs.existsSync(ICON_PATH)) {
    const img = nativeImage.createFromPath(ICON_PATH);
    if (!img.isEmpty()) return img;
  }
  return undefined;
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function ensureDirectories(paths) {
  fs.mkdirSync(paths.dataDir, { recursive: true });
  fs.mkdirSync(paths.outputsDir, { recursive: true });
}

function resolvePreferredPort() {
  if (IS_SMOKE_TEST) return 0;
  const raw = process.env.NAI_ATELIER_PORT || process.env.PORT;
  if (raw !== undefined && raw !== '') {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) {
      return parsed;
    }
  }
  return DEFAULT_DESKTOP_PORT;
}

async function startLocalServer(paths) {
  ensureDirectories(paths);
  process.env.HOST = '127.0.0.1';
  process.env.DATA_DIR = paths.dataDir;
  process.env.OUTPUTS_DIR = paths.outputsDir;

  // 必须在设置 DATA_DIR / OUTPUTS_DIR 后再 require server.js
  serverModule = require(path.join(REPO_ROOT, 'server.js'));

  const preferredPort = resolvePreferredPort();
  try {
    httpServer = await serverModule.bootstrap({ host: '127.0.0.1', port: preferredPort });
  } catch (err) {
    if (err && err.code === 'EADDRINUSE' && preferredPort !== 0) {
      console.warn(`[desktop] 端口 ${preferredPort} 已被占用，自动切换到随机空闲端口`);
      httpServer = await serverModule.bootstrap({ host: '127.0.0.1', port: 0 });
    } else {
      throw err;
    }
  }

  const addr = httpServer.address();
  const actualPort = addr && typeof addr === 'object' ? addr.port : preferredPort;
  const url = `http://127.0.0.1:${actualPort}`;

  runtimeInfo = {
    version: PKG_VERSION,
    port: actualPort,
    url,
    dataDir: paths.dataDir,
    outputsDir: paths.outputsDir,
    mode: paths.mode,
  };
  return runtimeInfo;
}

async function cleanupServer() {
  if (!shutdownPromise) {
    shutdownPromise = (async () => {
      if (serverModule && typeof serverModule.shutdown === 'function') {
        await serverModule.shutdown(httpServer);
      }
      httpServer = null;
    })();
  }
  await shutdownPromise;
}

function requestQuit() {
  if (isQuitting) return;
  if (!IS_SMOKE_TEST && serverModule && typeof serverModule.getRuntimeStatus === 'function') {
    const status = serverModule.getRuntimeStatus();
    if (status.runningJob) {
      const choice = dialog.showMessageBoxSync(mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined, {
        type: 'warning',
        title: '确认退出 NAI Atelier',
        message: '当前仍有生图任务正在运行。',
        detail: '现在退出会中止正在进行的请求，已完成的图片不受影响。确定要退出吗？',
        buttons: ['取消', '仍然退出'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      if (choice !== 1) return;
    }
  }
  isQuitting = true;
  app.quit();
}

function buildAppMenu() {
  const template = [
    {
      label: '文件',
      submenu: [
        {
          label: '打开作品目录',
          click: () => {
            if (runtimeInfo?.outputsDir) shell.openPath(runtimeInfo.outputsDir);
          },
        },
        {
          label: '打开数据目录',
          click: () => {
            if (runtimeInfo?.dataDir) shell.openPath(runtimeInfo.dataDir);
          },
        },
        {
          label: '在浏览器中打开',
          click: () => {
            if (runtimeInfo?.url) shell.openExternal(runtimeInfo.url);
          },
        },
        { type: 'separator' },
        {
          label: '退出 NAI Atelier',
          accelerator: 'Alt+F4',
          click: () => requestQuit(),
        },
      ],
    },
    {
      label: '视图',
      submenu: [
        { label: '刷新', role: 'reload' },
        { label: '强制刷新', role: 'forceReload' },
        { type: 'separator' },
        { label: '放大', role: 'zoomIn' },
        { label: '缩小', role: 'zoomOut' },
        { label: '重置缩放', role: 'resetZoom' },
        { type: 'separator' },
        { label: '切换全屏', role: 'togglefullscreen' },
        { label: '开发者工具', role: 'toggleDevTools' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createTray() {
  if (IS_SMOKE_TEST) return;
  const icon = getAppIcon();
  if (!icon) return;

  tray = new Tray(icon);
  tray.setToolTip(`NAI Atelier v${PKG_VERSION}`);

  const contextMenu = Menu.buildFromTemplate([
    { label: '显示主窗口', click: () => showMainWindow() },
    {
      label: '在浏览器中打开',
      click: () => {
        if (runtimeInfo?.url) shell.openExternal(runtimeInfo.url);
      },
    },
    { type: 'separator' },
    {
      label: '打开作品目录',
      click: () => {
        if (runtimeInfo?.outputsDir) shell.openPath(runtimeInfo.outputsDir);
      },
    },
    {
      label: '打开数据目录',
      click: () => {
        if (runtimeInfo?.dataDir) shell.openPath(runtimeInfo.dataDir);
      },
    },
    { type: 'separator' },
    { label: '退出 NAI Atelier', click: () => requestQuit() },
  ]);

  tray.setContextMenu(contextMenu);
  tray.on('click', () => showMainWindow());
  tray.on('double-click', () => showMainWindow());
}

function registerIpc() {
  ipcMain.handle('desktop:open-outputs', async () => {
    if (!runtimeInfo?.outputsDir) return '';
    return shell.openPath(runtimeInfo.outputsDir);
  });
  ipcMain.handle('desktop:open-data', async () => {
    if (!runtimeInfo?.dataDir) return '';
    return shell.openPath(runtimeInfo.dataDir);
  });
  ipcMain.handle('desktop:runtime-info', async () => runtimeInfo);
}

function createMainWindow(info) {
  const icon = getAppIcon();
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: '#141210',
    show: false,
    autoHideMenuBar: true,
    title: 'NAI Atelier',
    icon,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  if (!IS_SMOKE_TEST) {
    mainWindow.once('ready-to-show', () => {
      mainWindow?.show();
    });
  }

  mainWindow.on('close', (event) => {
    if (isQuitting || IS_SMOKE_TEST) return;
    if (tray) {
      event.preventDefault();
      mainWindow.hide();
      if (!hasShownTrayTip) {
        hasShownTrayTip = true;
        try {
          if (Notification.isSupported()) {
            new Notification({
              title: 'NAI Atelier 已最小化到托盘',
              body: '后台生图队列与局域网同步将继续运行，右键托盘图标可完全退出。',
              icon,
            }).show();
          }
        } catch {
          // 忽略通知异常
        }
      }
    } else {
      event.preventDefault();
      requestQuit();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  if (IS_SMOKE_TEST) {
    const smokeTimer = setTimeout(async () => {
      writeSmokeResult({ ok: false, error: 'smoke test timed out (20s)' });
      await cleanupServer();
      app.exit(1);
    }, 20000);

    mainWindow.webContents.once('did-fail-load', async (_event, code, desc) => {
      clearTimeout(smokeTimer);
      writeSmokeResult({ ok: false, error: `did-fail-load: ${code} ${desc}` });
      await cleanupServer();
      app.exit(1);
    });

    mainWindow.webContents.once('did-finish-load', async () => {
      clearTimeout(smokeTimer);
      try {
        const title = mainWindow.getTitle();
        const health = await fetchHealth(`${info.url}/api/health`);
        if (health.status !== 200 || !title) {
          throw new Error(`unexpected health=${health.status} title="${title}"`);
        }
        writeSmokeResult({
          ok: true,
          version: health.data?.version || PKG_VERSION,
          title,
          port: info.port,
          mode: info.mode,
          storageReady: Boolean(health.data?.storageReady),
        });
        await cleanupServer();
        app.exit(0);
      } catch (err) {
        writeSmokeResult({ ok: false, error: err.message || String(err) });
        await cleanupServer();
        app.exit(1);
      }
    });
  }

  mainWindow.loadURL(info.url);
}

const hasLock = IS_SMOKE_TEST ? true : app.requestSingleInstanceLock();

if (!hasLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });

  app.on('before-quit', (event) => {
    if (shutdownPromise) return;
    isQuitting = true;
    event.preventDefault();
    cleanupServer().finally(() => {
      if (tray) {
        tray.destroy();
        tray = null;
      }
      app.exit(0);
    });
  });

  app.on('window-all-closed', () => {
    if (IS_SMOKE_TEST || !tray) {
      requestQuit();
    }
  });

  app.whenReady().then(async () => {
    try {
      const paths = resolveDesktopPaths({
        env: process.env,
        isPackaged: app.isPackaged,
        repoRoot: REPO_ROOT,
        exePath: app.getPath('exe'),
        userDataDir: app.getPath('userData'),
      });
      registerIpc();
      buildAppMenu();
      const info = await startLocalServer(paths);
      createTray();
      createMainWindow(info);
    } catch (err) {
      const message = err?.message || String(err);
      if (IS_SMOKE_TEST) {
        writeSmokeResult({ ok: false, error: message });
      } else {
        dialog.showErrorBox('NAI Atelier 启动失败', message);
      }
      await cleanupServer();
      app.exit(1);
    }
  });
}
