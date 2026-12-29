/* ==========================================================================
   NAI Atelier v3.0 — Application Bootstrap & Top-Level Workspace Router
   ========================================================================== */

import { state, api, on, emit, toast } from './api.js?v=3.1.0';
import { initPngInspectorBindings } from './image-prep.js?v=3.1.0';
import {
  initStudio,
  populateStudioCapabilities,
  syncStudioFromConfig,
  syncPromptPresetDropdown,
  syncAlbumDropdowns,
  syncStudioAssetPickers,
  renderStudioStage,
  refreshJobsOnce,
} from './studio.js?v=3.1.0';
import {
  initCharactersAndVault,
  renderCharacterLibrary,
  renderReferenceVault,
} from './characters.js?v=3.1.0';
import {
  initGalleryAndSettings,
  renderGallery,
  syncSettingsFromConfig,
  refreshDiagnosticsPanel,
} from './gallery.js?v=3.1.0';
import { initComicStudio, renderComicStudio } from './comic-studio.js?v=3.1.0';
import { initComicComposer } from './comic-composer.js?v=3.1.0';

function toRecordArray(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') return Object.values(value);
  return [];
}

const VIEWS = ['studio', 'assets', 'comic', 'gallery', 'llm-settings', 'nai-settings'];
const THEME_STORAGE_KEY = 'nai-atelier-theme';
const VALID_THEMES = new Set(['parchment', 'walnut', 'classic']);

function getCurrentTheme() {
  const current = document.documentElement.dataset.theme;
  return VALID_THEMES.has(current) ? current : 'walnut';
}

const THEME_ORDER = ['parchment', 'walnut', 'classic'];
const THEME_ICON = {
  parchment: '☀',
  walnut: '☾',
  classic: '✦',
};
const THEME_LABEL = {
  parchment: '羊皮纸（日）',
  walnut: '胡桃木（夜）',
  classic: '星夜紫（原版）',
};

function updateThemeToggleUi(theme) {
  document.querySelectorAll('#theme-switcher [data-theme-pick]').forEach((btn) => {
    const active = btn.dataset.themePick === theme;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  const mobileBtn = document.getElementById('btn-mobile-theme-cycle');
  if (mobileBtn) {
    mobileBtn.textContent = THEME_ICON[theme] || '☀';
    mobileBtn.title = `当前主题：${THEME_LABEL[theme] || theme}（点击切换）`;
    mobileBtn.setAttribute('aria-label', mobileBtn.title);
  }
}

const THEME_BAR_BG = {
  parchment: '#efe7d6',
  walnut: '#131211',
  classic: '#11111b',
};

function applyTheme(theme, { persist = true } = {}) {
  const normalized = VALID_THEMES.has(theme) ? theme : 'walnut';
  document.documentElement.dataset.theme = normalized;
  const meta = document.getElementById('meta-color-scheme');
  if (meta) meta.content = normalized === 'parchment' ? 'light' : 'dark';
  if (typeof window.AndroidBridge?.setSystemBarTheme === 'function') {
    window.AndroidBridge.setSystemBarTheme(normalized === 'parchment', THEME_BAR_BG[normalized] || '#131211');
  }
  if (persist) {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, normalized);
    } catch {
      // ignore storage errors
    }
  }
  updateThemeToggleUi(normalized);
  emit('theme:changed', normalized);
}

function switchWorkspaceTab(rawTabName) {
  const tabName = rawTabName === 'settings' ? 'llm-settings' : rawTabName;
  if (!VIEWS.includes(tabName)) return;
  state.activeTab = tabName;

  document.querySelectorAll('.nav-tab[data-nav]').forEach((btn) => {
    const active = btn.dataset.nav === tabName;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });

  for (const name of VIEWS) {
    const viewEl = document.getElementById(`view-${name}`);
    if (viewEl) viewEl.hidden = name !== tabName;
  }

  if (tabName === 'nai-settings') {
    void refreshDiagnosticsPanel();
  } else if (tabName === 'comic') {
    renderComicStudio();
  } else if (tabName === 'gallery') {
    renderGallery();
  }
}

async function reloadLibraryState() {
  const [histRes, albRes, recRes, trashRes, favRes, comicsRes] = await Promise.all([
    api('GET', '/api/history'),
    api('GET', '/api/albums'),
    api('GET', '/api/records'),
    api('GET', '/api/trash'),
    api('GET', '/api/prompts'),
    api('GET', '/api/comics'),
  ]);

  state.history = histRes.items || [];
  state.albums = albRes.albums || [];
  state.records = recRes.records || [];
  state.trash = trashRes.items || [];
  state.promptFavs = favRes.prompts || [];
  state.comics = comicsRes.comics || [];

  syncAlbumDropdowns();
  renderStudioStage();
  renderGallery();
  renderComicStudio();
}

async function bootstrapApp() {
  applyTheme(getCurrentTheme(), { persist: false });
  document.getElementById('theme-switcher')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-theme-pick]');
    if (!btn) return;
    applyTheme(btn.dataset.themePick, { persist: true });
  });

  document.getElementById('btn-mobile-theme-cycle')?.addEventListener('click', () => {
    const cur = getCurrentTheme();
    const next = THEME_ORDER[(THEME_ORDER.indexOf(cur) + 1) % THEME_ORDER.length];
    applyTheme(next, { persist: true });
  });

  if (typeof window.AndroidBridge?.importBackupZip === 'function') {
    const card = document.getElementById('android-migration-card');
    if (card) card.hidden = false;
    document.getElementById('btn-android-import-zip')?.addEventListener('click', () => {
      window.AndroidBridge.importBackupZip();
    });
    document.getElementById('btn-android-export-zip')?.addEventListener('click', () => {
      window.AndroidBridge.exportBackupZip?.();
    });
  }

  if (typeof window.AndroidBridge?.checkGitHubUpdates === 'function') {
    const updateBtn = document.getElementById('btn-open-android-update');
    const updateCard = document.getElementById('android-update-card');
    const badgeEl = document.getElementById('android-update-badge');
    const localEl = document.getElementById('android-update-local');
    const statusEl = document.getElementById('android-update-status');
    const progressWrap = document.getElementById('android-update-progress-wrap');
    const progressBar = document.getElementById('android-update-progress-bar');
    const checkBtn = document.getElementById('btn-android-check-update');
    const hotBtn = document.getElementById('btn-android-hot-update');
    const apkBtn = document.getElementById('btn-android-apk-update');
    const restartBtn = document.getElementById('btn-android-restart-now');

    let lastCheckData = null;

    if (updateBtn) updateBtn.hidden = false;
    if (updateCard) updateCard.hidden = false;

    const refreshLocalLabel = () => {
      try {
        const info = JSON.parse(window.AndroidBridge.getAppUpdateInfo?.() || '{}');
        const shortSha = (info.installedCommit || 'dev').slice(0, 7);
        if (localEl) {
          localEl.textContent = `当前版本：v${info.apkVersionName || state.version} (code ${info.apkVersionCode || '?'}) · 代码 ${shortSha}`;
        }
      } catch {
        // ignore
      }
    };
    refreshLocalLabel();

    const triggerCheck = () => {
      if (badgeEl) badgeEl.textContent = '检查中…';
      if (statusEl) statusEl.textContent = '正在连接 GitHub 获取最新版本信息…';
      if (checkBtn) checkBtn.disabled = true;
      if (hotBtn) hotBtn.hidden = true;
      if (apkBtn) apkBtn.hidden = true;
      if (restartBtn) restartBtn.hidden = true;
      if (progressWrap) progressWrap.hidden = true;
      window.AndroidBridge.checkGitHubUpdates();
    };

    window.__onAndroidUpdateEvent = (evt) => {
      if (!evt || typeof evt !== 'object') return;
      if (evt.type === 'check_result') {
        lastCheckData = evt.data || {};
        if (checkBtn) checkBtn.disabled = false;
        const {
          hasHotUpdate,
          hasApkUpdate,
          needsApkUpgrade,
          remoteCommitShort,
          remoteCommitMessage,
          remoteVersionName,
          remoteVersionCode,
          apkSize,
        } = lastCheckData;

        if (!hasHotUpdate && !hasApkUpdate) {
          if (badgeEl) badgeEl.textContent = '已是最新';
          if (statusEl) {
            statusEl.textContent = `已是最新版本（${remoteCommitShort || 'main'}）：${remoteCommitMessage || ''}`;
          }
          return;
        }

        const sizeText = apkSize ? `（约 ${(apkSize / 1024 / 1024).toFixed(1)} MB）` : '';
        if (needsApkUpgrade || (hasApkUpdate && !hasHotUpdate)) {
          if (badgeEl) badgeEl.textContent = '发现新版 APK';
          if (statusEl) {
            statusEl.textContent = `发现新版安装包 v${remoteVersionName || '?'} (code ${remoteVersionCode || '?'})${sizeText}：${remoteCommitMessage || ''}`;
          }
          if (apkBtn) apkBtn.hidden = false;
        } else if (hasHotUpdate) {
          if (badgeEl) badgeEl.textContent = '发现代码更新';
          if (statusEl) {
            statusEl.textContent = `发现最新提交 ${remoteCommitShort}：${remoteCommitMessage || '点击热更新立即同步'}`;
          }
          if (hotBtn) hotBtn.hidden = false;
          if (hasApkUpdate && apkBtn) apkBtn.hidden = false;
        }
      } else if (evt.type === 'progress') {
        if (progressWrap) progressWrap.hidden = false;
        if (progressBar) progressBar.style.width = `${Math.max(0, Math.min(100, Number(evt.percent) || 0))}%`;
        if (statusEl) statusEl.textContent = evt.message || '正在处理…';
      } else if (evt.type === 'hot_done') {
        if (progressWrap) progressWrap.hidden = true;
        if (badgeEl) badgeEl.textContent = '更新完成';
        if (statusEl) {
          statusEl.textContent = `已更新 ${evt.data?.extractedFiles || 0} 个代码文件，请重启应用生效（data/ 与 outputs/ 完全保留）。`;
        }
        if (hotBtn) hotBtn.hidden = true;
        if (restartBtn) restartBtn.hidden = false;
        if (checkBtn) checkBtn.disabled = false;
        refreshLocalLabel();
        toast('代码热更新完成，点击「立即重启生效」即可！', 'ok', 6000);
      } else if (evt.type === 'apk_ready') {
        if (checkBtn) checkBtn.disabled = false;
        if (badgeEl) badgeEl.textContent = '等待安装';
      } else if (evt.type === 'error') {
        if (checkBtn) checkBtn.disabled = false;
        if (progressWrap) progressWrap.hidden = true;
        if (badgeEl) badgeEl.textContent = '更新失败';
        if (statusEl) statusEl.textContent = evt.message || '操作失败，请检查网络后重试。';
        toast(evt.message || '更新失败', 'error', 5000);
      }
    };

    updateBtn?.addEventListener('click', () => {
      const modal = document.getElementById('sync-modal');
      if (modal && !modal.open) modal.showModal();
      updateCard?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      triggerCheck();
    });
    checkBtn?.addEventListener('click', triggerCheck);
    hotBtn?.addEventListener('click', () => {
      if (hotBtn) hotBtn.disabled = true;
      if (checkBtn) checkBtn.disabled = true;
      window.AndroidBridge.applyHotUpdate(lastCheckData?.remoteCommit || 'main');
    });
    apkBtn?.addEventListener('click', () => {
      if (!lastCheckData?.apkUrl) return;
      if (apkBtn) apkBtn.disabled = true;
      if (checkBtn) checkBtn.disabled = true;
      window.AndroidBridge.downloadAndInstallApk(lastCheckData.apkUrl);
    });
    restartBtn?.addEventListener('click', () => {
      window.AndroidBridge.restartAppNow?.();
    });
  }

  // Top navigation bindings
  document.getElementById('btn-brand-home')?.addEventListener('click', () => {
    switchWorkspaceTab('studio');
    document.querySelector('#view-studio .studio-stage-scroll')?.scrollTo({ top: 0, behavior: 'smooth' });
  });
  document.querySelectorAll('.nav-tab[data-nav]').forEach((btn) => {
    btn.addEventListener('click', () => switchWorkspaceTab(btn.dataset.nav));
  });

  // Generic modal close buttons
  document.querySelectorAll('[data-close-dialog]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.getElementById(btn.dataset.closeDialog)?.close();
    });
  });

  on('nav:switch', switchWorkspaceTab);
  on('gallery:reload', () => void reloadLibraryState());
  on('jobs:completed', () => void reloadLibraryState());
  on('state:config', () => {
    syncStudioFromConfig();
    syncPromptPresetDropdown();
    syncSettingsFromConfig();
  });

  // Initialize module event handlers
  initPngInspectorBindings();
  initStudio();
  initCharactersAndVault();
  initGalleryAndSettings();
  initComicStudio();
  initComicComposer();

  try {
    const [
      health,
      caps,
      cfgRes,
      presetsRes,
      histRes,
      albRes,
      recRes,
      trashRes,
      favRes,
      charsRes,
      refsRes,
      comicsRes,
    ] = await Promise.all([
      api('GET', '/api/health'),
      api('GET', '/api/nai/capabilities'),
      api('GET', '/api/config'),
      api('GET', '/api/prompt-presets'),
      api('GET', '/api/history'),
      api('GET', '/api/albums'),
      api('GET', '/api/records'),
      api('GET', '/api/trash'),
      api('GET', '/api/prompts'),
      api('GET', '/api/characters'),
      api('GET', '/api/references'),
      api('GET', '/api/comics'),
    ]);

    state.version = health.version || '3.1.0';
    const verPill = document.getElementById('app-version-pill');
    if (verPill) verPill.textContent = `v${state.version}`;

    state.capabilities = {
      models: toRecordArray(caps.models),
      ucPresets: toRecordArray(caps.ucPresets),
      qualityPresets: toRecordArray(caps.qualityPresets),
      directorSizes: toRecordArray(caps.directorSizes),
      directorBuckets: toRecordArray(caps.directorBuckets),
    };
    state.config = cfgRes.config;
    state.promptPresets = {
      presets: presetsRes.presets || [],
      activeId: presetsRes.activeId || '',
      structuredOutput: Boolean(presetsRes.structuredOutput),
      skills: presetsRes.skills || [],
      activeSkills: Array.isArray(presetsRes.activeSkills)
        ? presetsRes.activeSkills
        : cfgRes.config?.llm?.activeSkills || [],
    };
    state.history = histRes.items || [];
    state.albums = albRes.albums || [];
    state.records = recRes.records || [];
    state.trash = trashRes.items || [];
    state.promptFavs = favRes.prompts || [];
    state.characters = charsRes.characters || [];
    state.references = refsRes.items || [];
    state.comics = comicsRes.comics || [];
    if (state.comics.length) state.activeComicId = state.comics[0].id;

    const safeRun = (label, fn) => {
      try {
        fn();
      } catch (err) {
        console.error(`[bootstrap:${label}]`, err);
        toast(`部分界面初始化异常（${label}）：${err.message}`, 'warn', 5000);
      }
    };

    safeRun('capabilities', populateStudioCapabilities);
    safeRun('studio-config', syncStudioFromConfig);
    safeRun('settings-config', syncSettingsFromConfig);
    safeRun('albums', syncAlbumDropdowns);
    safeRun('asset-pickers', syncStudioAssetPickers);

    safeRun('studio-stage', renderStudioStage);
    safeRun('characters', renderCharacterLibrary);
    safeRun('vault', renderReferenceVault);
    safeRun('gallery', renderGallery);
    safeRun('comics', renderComicStudio);

    await refreshJobsOnce();
  } catch (error) {
    toast(`初始化加载失败：${error.message}`, 'error', 6000);
  }
}

void bootstrapApp();
