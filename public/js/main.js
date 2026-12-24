/* ==========================================================================
   NAI Atelier v3.0 — Application Bootstrap & Top-Level Workspace Router
   ========================================================================== */

import { state, api, on, emit, toast } from './api.js?v=3.0.1-3';
import { initPngInspectorBindings } from './image-prep.js?v=3.0.1-3';
import {
  initStudio,
  populateStudioCapabilities,
  syncStudioFromConfig,
  syncPromptPresetDropdown,
  syncAlbumDropdowns,
  syncStudioAssetPickers,
  renderStudioStage,
  refreshJobsOnce,
} from './studio.js?v=3.0.1-3';
import {
  initCharactersAndVault,
  renderCharacterLibrary,
  renderReferenceVault,
} from './characters.js?v=3.0.1-3';
import {
  initGalleryAndSettings,
  renderGallery,
  syncSettingsFromConfig,
  refreshDiagnosticsPanel,
} from './gallery.js?v=3.0.1-3';
import { initComicStudio, renderComicStudio } from './comic-studio.js?v=3.0.1-3';
import { initComicComposer } from './comic-composer.js?v=3.0.1-3';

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

function updateThemeToggleUi(theme) {
  document.querySelectorAll('#theme-switcher [data-theme-pick]').forEach((btn) => {
    const active = btn.dataset.themePick === theme;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
}

function applyTheme(theme, { persist = true } = {}) {
  const normalized = VALID_THEMES.has(theme) ? theme : 'walnut';
  document.documentElement.dataset.theme = normalized;
  const meta = document.getElementById('meta-color-scheme');
  if (meta) meta.content = normalized === 'parchment' ? 'light' : 'dark';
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

  // Top navigation bindings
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

    state.version = health.version || '3.0.1';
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
