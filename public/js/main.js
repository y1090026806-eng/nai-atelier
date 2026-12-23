/* ==========================================================================
   NAI Atelier v3.0 — Application Bootstrap & Top-Level Workspace Router
   ========================================================================== */

import { state, api, on, emit, toast } from './api.js';
import { initPngInspectorBindings } from './image-prep.js';
import {
  initStudio,
  populateStudioCapabilities,
  syncStudioFromConfig,
  syncPromptPresetDropdown,
  syncAlbumDropdowns,
  syncStudioAssetPickers,
  renderStudioStage,
  refreshJobsOnce,
} from './studio.js';
import {
  initCharactersAndVault,
  renderCharacterLibrary,
  renderReferenceVault,
} from './characters.js';
import {
  initGalleryAndSettings,
  renderGallery,
  syncSettingsFromConfig,
  refreshDiagnosticsPanel,
} from './gallery.js';
import { initComicStudio, renderComicStudio } from './comic-studio.js';
import { initComicComposer } from './comic-composer.js';

const VIEWS = ['studio', 'assets', 'comic', 'gallery', 'settings'];

function switchWorkspaceTab(tabName) {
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

  const railToggle = document.getElementById('btn-toggle-rail');
  if (railToggle) railToggle.hidden = tabName !== 'studio';

  if (tabName === 'settings') {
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

    state.version = health.version || '3.0.0';
    const verPill = document.getElementById('app-version-pill');
    if (verPill) verPill.textContent = `v${state.version}`;

    state.capabilities = {
      models: caps.models || [],
      ucPresets: caps.ucPresets || [],
      qualityPresets: caps.qualityPresets || [],
      directorSizes: caps.directorSizes || [],
      directorBuckets: caps.directorBuckets || [],
    };
    state.config = cfgRes.config;
    state.promptPresets = {
      presets: presetsRes.presets || [],
      activeId: presetsRes.activeId || '',
      structuredOutput: Boolean(presetsRes.structuredOutput),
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

    populateStudioCapabilities();
    syncStudioFromConfig();
    syncSettingsFromConfig();
    syncAlbumDropdowns();
    syncStudioAssetPickers();

    renderStudioStage();
    renderCharacterLibrary();
    renderReferenceVault();
    renderGallery();
    renderComicStudio();

    await refreshJobsOnce();
  } catch (error) {
    toast(`初始化加载失败：${error.message}`, 'error', 6000);
  }
}

void bootstrapApp();
