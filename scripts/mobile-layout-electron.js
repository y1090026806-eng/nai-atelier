'use strict';

/**
 * Electron 手机视口（411×890）真实渲染布局校验脚本。
 * 通过 Electron 启动本地临时服务并打开 411×890 隐藏窗口，验证：
 * 1. .studio-center 正常展开（不再坍缩为 0px）
 * 2. #studio-prompt-input 可见、宽度 > 200px、位于可视区域内
 * 3. 左侧参数栏默认收起，点击 #btn-expand-rail 后正常展开（宽 > 250px），点击 #btn-toggle-rail 后收起
 * 4. 切换 6 个主 Tab 后页面均无明显横向溢出（scrollWidth <= innerWidth + 4）
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');

const ROOT = path.resolve(__dirname, '..');
const OUT_FILE = process.env.NAI_MOBILE_TEST_OUT || '';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nai-mobile-layout-'));
process.env.HOST = '127.0.0.1';
process.env.DATA_DIR = path.join(tmpDir, 'data');
process.env.OUTPUTS_DIR = path.join(tmpDir, 'outputs');

let httpServer = null;
let serverMod = null;

function writeOut(payload) {
  const line = `[mobile-layout] ${payload.ok ? 'OK' : 'FAIL'} ${JSON.stringify(payload)}`;
  console.log(line);
  if (OUT_FILE) {
    fs.writeFileSync(OUT_FILE, JSON.stringify(payload, null, 2), 'utf8');
  }
}

async function cleanup() {
  try {
    if (serverMod && httpServer) await serverMod.shutdown(httpServer);
  } catch {
    // ignore
  }
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

app.whenReady().then(async () => {
  try {
    serverMod = require(path.join(ROOT, 'server.js'));
    httpServer = await serverMod.bootstrap({ host: '127.0.0.1', port: 0 });
    const port = httpServer.address().port;
    const url = `http://127.0.0.1:${port}`;

    const win = new BrowserWindow({
      width: 411,
      height: 890,
      useContentSize: true,
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });

    await win.loadURL(url);
    await new Promise((r) => setTimeout(r, 800));

    const result = await win.webContents.executeJavaScript(`(async () => {
      const checks = [];
      const add = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail: String(detail || '') });

      const wait = (ms) => new Promise(r => setTimeout(r, ms));
      const rect = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return { w: Math.round(r.width), h: Math.round(r.height), top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right), display: cs.display, visibility: cs.visibility, pointerEvents: cs.pointerEvents, hidden: el.hidden };
      };

      const center = rect('.studio-center');
      add('studio-center width > 350', center && center.w > 350, JSON.stringify(center));

      const prompt = rect('#studio-prompt-input');
      add('studio-prompt-input visible in viewport', prompt && prompt.w > 200 && prompt.h > 30 && prompt.top >= 0 && prompt.bottom <= window.innerHeight + 2, JSON.stringify(prompt));

      const expandBtn = rect('#btn-expand-rail');
      add('btn-expand-rail visible initially', expandBtn && !expandBtn.hidden && expandBtn.w > 40, JSON.stringify(expandBtn));

      const railCollapsed = rect('.studio-rail');
      add('studio-rail hidden when collapsed', railCollapsed && railCollapsed.visibility === 'hidden', JSON.stringify(railCollapsed));

      document.getElementById('btn-expand-rail')?.click();
      await wait(450);
      const railOpen = rect('.studio-rail');
      const backdropOpen = rect('#studio-rail-backdrop');
      const hasCollapsedOpen = document.getElementById('studio-layout')?.classList.contains('is-rail-collapsed');
      add('studio-rail opens on click', !hasCollapsedOpen && railOpen && railOpen.visibility === 'visible' && railOpen.w > 250, 'collapsed=' + hasCollapsedOpen + ' ' + JSON.stringify(railOpen));
      add('studio-rail-backdrop shown when open', backdropOpen && !backdropOpen.hidden && backdropOpen.w > 350, JSON.stringify(backdropOpen));

      document.getElementById('btn-toggle-rail')?.click();
      await wait(450);
      const railClosedAgain = rect('.studio-rail');
      const hasCollapsedAfter = document.getElementById('studio-layout')?.classList.contains('is-rail-collapsed');
      const backdropClosed = rect('#studio-rail-backdrop');
      add('studio-rail closes via toggle button', hasCollapsedAfter && railClosedAgain && railClosedAgain.pointerEvents === 'none' && backdropClosed && backdropClosed.hidden, 'collapsed=' + hasCollapsedAfter + ' ' + JSON.stringify(railClosedAgain));

      const header = rect('.app-header');
      add('app-header compact <= 96px', header && header.h <= 96, JSON.stringify(header));

      const tabs = ['studio', 'assets', 'comic', 'gallery', 'llm-settings', 'nai-settings'];
      for (const tab of tabs) {
        document.querySelector('.nav-tab[data-nav="' + tab + '"]')?.click();
        await wait(120);
        const overflow = document.documentElement.scrollWidth - window.innerWidth;
        add('no horizontal overflow on ' + tab, overflow <= 4, 'scrollWidth=' + document.documentElement.scrollWidth + ' innerWidth=' + window.innerWidth);
      }

      document.querySelector('.nav-tab[data-nav="gallery"]')?.click();
      await wait(120);
      const galToolbar = rect('.gallery-toolbar');
      const galAlbum = rect('.gallery-album-row');
      const galTopH = (galToolbar?.h || 0) + (galAlbum?.h || 0);
      add('gallery top controls compact <= 150px', galTopH > 0 && galTopH <= 150, 'toolbar=' + (galToolbar?.h || 0) + ' album=' + (galAlbum?.h || 0) + ' total=' + galTopH);

      document.getElementById('btn-gallery-tools-toggle')?.click();
      await wait(80);
      const drawerOpen = document.getElementById('gallery-tools-drawer')?.classList.contains('is-open');
      add('gallery tools drawer toggles open', drawerOpen, 'isOpen=' + drawerOpen);
      document.getElementById('btn-gallery-tools-toggle')?.click();

      const prevTheme = document.documentElement.dataset.theme;
      document.getElementById('btn-mobile-theme-cycle')?.click();
      await wait(60);
      const nextTheme = document.documentElement.dataset.theme;
      add('mobile theme cycle button switches theme', prevTheme !== nextTheme, prevTheme + ' -> ' + nextTheme);

      document.getElementById('btn-brand-home')?.click();
      await wait(120);
      const studioVisible = !document.getElementById('view-studio')?.hidden;
      add('brand star navigates back to studio', studioVisible, 'studioHidden=' + document.getElementById('view-studio')?.hidden);

      const failed = checks.filter(c => !c.ok);
      return { ok: failed.length === 0, checks, failedCount: failed.length };
    })()`);

    writeOut(result);
    win.destroy();
    await cleanup();
    app.exit(result.ok ? 0 : 1);
  } catch (err) {
    writeOut({ ok: false, error: err.message || String(err) });
    await cleanup();
    app.exit(1);
  }
});
