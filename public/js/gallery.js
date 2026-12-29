/* ==========================================================================
   NAI Atelier v3.0 — Gallery, Records, Lightbox v3, Modals & Settings
   ========================================================================== */

import {
  state,
  api,
  on,
  emit,
  toast,
  askConfirm,
  askPrompt,
  escapeHtml,
  formatTime,
  downloadFromApi,
  splitPromptTags,
  parseTagWeight,
  adjustPromptTagAtIndex,
  resolveItemNaturalMeta,
  copyTextToClipboard,
} from './api.js?v=3.1.0';

let activeAlbumFilter = '__all__'; // '__all__' | '__uncat__' | albumId
let galleryViewMode = 'images'; // 'images' | 'records'
let compactMode = false;
let batchMode = false;
let selectedIds = new Set();

let lightboxItemId = '';
let lightboxNaturalMeta = null;
let lightboxCharacters = [];
let editingBlocks = [];

const ACTIVE_LLM_PRESET_KEY = 'nai-atelier-active-llm-preset';
const ACTIVE_NAI_PRESET_KEY = 'nai-atelier-active-nai-preset';
let selectedLlmPresetId = '';
let selectedNaiPresetId = '';
let currentLlmModels = [];
let favsTargetMode = 'studio'; // 'studio' | 'nai'

function makeClientPresetId(prefix = 'preset') {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function readStoredPresetId(key) {
  try {
    return localStorage.getItem(key) || '';
  } catch {
    return '';
  }
}

function writeStoredPresetId(key, id) {
  try {
    if (id) localStorage.setItem(key, id);
    else localStorage.removeItem(key);
  } catch {
    // ignore storage errors
  }
}

function matchActiveLlmPresetId(cfg) {
  const presets = cfg?.llm?.presets || [];
  const savedId = selectedLlmPresetId || readStoredPresetId(ACTIVE_LLM_PRESET_KEY);
  if (savedId && presets.some((p) => p.id === savedId)) return savedId;
  const match = presets.find(
    (p) =>
      p.baseUrl === cfg?.llm?.baseUrl &&
      p.model === cfg?.llm?.model &&
      (p.apiKey || '') === (cfg?.llm?.apiKey || ''),
  );
  return match?.id || '';
}

function matchActiveNaiPresetId(cfg) {
  const presets = cfg?.novelai?.presets || [];
  const savedId = selectedNaiPresetId || readStoredPresetId(ACTIVE_NAI_PRESET_KEY);
  if (savedId && presets.some((p) => p.id === savedId)) return savedId;
  const match = presets.find(
    (p) =>
      p.model === cfg?.novelai?.model &&
      (p.artistPrompt || '') === (cfg?.novelai?.artistPrompt || '') &&
      (p.basePositive || '') === (cfg?.novelai?.basePositive || ''),
  );
  return match?.id || '';
}

const LB_MIN_SCALE = 0.08;
const LB_MAX_SCALE = 6.0;
const lbView = {
  mode: 'fit', // 'fit' | 'width' | 'actual' | 'free'
  scale: 1,
  fitScale: 1,
  panX: 0,
  panY: 0,
  natW: 0,
  natH: 0,
  expanded: false,
};
let lbResizeObserver = null;

/* Gallery Filtering & Rendering ------------------------------------------- */

function getFilteredHistory() {
  const q = (document.getElementById('gallery-search-input')?.value || '').trim().toLowerCase();
  return state.history.filter((item) => {
    if (activeAlbumFilter === '__uncat__' && item.albumId) return false;
    if (
      activeAlbumFilter !== '__all__' &&
      activeAlbumFilter !== '__uncat__' &&
      item.albumId !== activeAlbumFilter
    ) {
      return false;
    }
    if (!q) return true;
    const charText = (item.characters || [])
      .map((c) => `${c.name || ''} ${c.prompt || ''}`)
      .join(' ');
    const hay = [
      item.userText,
      item.prompt,
      item.llmTags,
      item.model,
      item.filename,
      String(item.seed ?? ''),
      charText,
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return hay.includes(q);
  });
}

export function renderGallery() {
  const navCount = document.getElementById('nav-count-gallery');
  if (navCount) navCount.textContent = String(state.history.length);
  const trashPill = document.getElementById('trash-count-pill');
  if (trashPill) trashPill.textContent = String(state.trash.length);

  renderAlbumChips();

  const gridEl = document.getElementById('gallery-grid');
  const recordsEl = document.getElementById('records-list');
  if (!gridEl || !recordsEl) return;

  gridEl.hidden = galleryViewMode !== 'images';
  recordsEl.hidden = galleryViewMode !== 'records';
  gridEl.classList.toggle('is-compact', compactMode);

  if (galleryViewMode === 'records') {
    renderRecordsView(recordsEl);
    return;
  }

  const list = getFilteredHistory();
  if (list.length === 0) {
    gridEl.innerHTML = `<div class="hero-empty" style="grid-column: 1 / -1; margin: 36px auto;">
      <h3>${state.history.length === 0 ? '画廊暂无作品' : '当前筛选下没有匹配作品'}</h3>
      <p class="help-text">在「灵感工坊」或「分镜与漫画」生成的每一张图片都会自动嵌入完整 PNG 元数据并归档至此。</p>
    </div>`;
    return;
  }

  gridEl.innerHTML = list
    .map((item) => {
      const isSelected = selectedIds.has(item.id);
      const modelShort = (item.model || '')
        .replace('nai-diffusion-', 'V')
        .replace('-full', '')
        .toUpperCase();
      const meta = resolveItemNaturalMeta(item);
      const slotText = meta.naturalText || item.prompt || item.filename;
      const slotLabel = meta.naturalText ? '原词' : 'Tags';
      return `
        <article class="art-card ${isSelected ? 'is-selected' : ''}" data-art-id="${escapeHtml(item.id)}">
          <div class="art-thumb-wrap" data-open-art="${escapeHtml(item.id)}">
            ${
              batchMode
                ? `<button type="button" class="art-select-check" data-toggle-sel="${escapeHtml(item.id)}">${isSelected ? '✓' : ''}</button>`
                : ''
            }
            <img src="${escapeHtml(item.url)}" alt="${escapeHtml(item.filename)}" loading="lazy" />
            <div class="art-badges">
              ${modelShort ? `<span class="badge">${escapeHtml(modelShort)}</span>` : ''}
              ${item.action === 'img2img' ? `<span class="badge badge-ok">I2I</span>` : ''}
              ${item.referenceCount > 0 ? `<span class="badge badge-warn">Ref×${item.referenceCount}</span>` : ''}
            </div>
          </div>
          <div class="art-info">
            <p class="art-title" title="${escapeHtml(meta.displayTitle)}">
              ${escapeHtml(meta.displayTitle)}
            </p>
            <div class="art-natural-slot ${meta.naturalText ? '' : 'is-direct'}" title="${escapeHtml(slotText)}">
              <span class="art-natural-tag">${slotLabel}</span>
              <p class="art-natural-text">${escapeHtml(slotText)}</p>
            </div>
            <div class="art-sub">
              <span>${item.width || '?'}×${item.height || '?'}</span>
              <span>${escapeHtml(formatTime(item.createdAt))}</span>
            </div>
          </div>
        </article>
      `;
    })
    .join('');

  updateBatchSelectionBar();
}

function renderAlbumChips() {
  const bar = document.getElementById('gallery-album-chips');
  if (!bar) return;
  const uncatCount = state.history.filter((i) => !i.albumId).length;

  const chips = [
    `<button type="button" class="filter-chip ${activeAlbumFilter === '__all__' ? 'is-active' : ''}" data-album-chip="__all__">全部 (${state.history.length})</button>`,
    `<button type="button" class="filter-chip ${activeAlbumFilter === '__uncat__' ? 'is-active' : ''}" data-album-chip="__uncat__">未分类 (${uncatCount})</button>`,
    ...state.albums.map(
      (a) => `
      <button type="button" class="filter-chip ${activeAlbumFilter === a.id ? 'is-active' : ''}" data-album-chip="${escapeHtml(a.id)}">
        ${a.coverUrl ? `<img src="${escapeHtml(a.coverUrl)}" alt="" />` : ''}
        <span>${escapeHtml(a.name)} (${a.count || 0})</span>
      </button>
    `,
    ),
  ];
  bar.innerHTML = chips.join('');

  const isRealAlbum = activeAlbumFilter !== '__all__' && activeAlbumFilter !== '__uncat__';
  const renBtn = document.getElementById('btn-rename-album');
  const delBtn = document.getElementById('btn-delete-album');
  if (renBtn) renBtn.hidden = !isRealAlbum;
  if (delBtn) delBtn.hidden = !isRealAlbum;
}

function updateBatchSelectionBar() {
  const bar = document.getElementById('gallery-batch-bar');
  const countEl = document.getElementById('gallery-selected-count');
  if (bar) bar.hidden = !batchMode;
  if (countEl) countEl.textContent = `已选 ${selectedIds.size} 张`;
}

/* Records & Tag Variants View --------------------------------------------- */

function renderRecordsView(container) {
  if (state.records.length === 0) {
    container.innerHTML = `<div class="hero-empty" style="margin: 32px auto;">
      <h3>暂无创作记录</h3>
      <p class="help-text">通过自然语言生成图片时，系统会自动把原始输入与每次 LLM 产出的 Tag 版本归档，方便重 Roll Tags 或对比出图。</p>
    </div>`;
    return;
  }

  container.innerHTML = state.records
    .map(
      (rec) => `
      <article class="panel-card">
        <div class="panel-head" style="flex-wrap: wrap;">
          <strong>${escapeHtml(rec.title || rec.userText?.slice(0, 32) || '生成记录')}</strong>
          <div class="inline-group">
            <span class="badge">${(rec.variants || []).length} 个 Tag 版本</span>
            ${
              rec.userText
                ? `<button type="button" class="btn btn-sm" data-reroll-record="${escapeHtml(rec.id)}">🎲 重 Roll 新 Tag 版本</button>`
                : ''
            }
          </div>
        </div>
        <div class="natural-lang-card">
          <div class="natural-lang-head">
            <div class="inline-group">
              <span class="natural-lang-title">用户输入（自然语言）</span>
              <span class="badge badge-primary">原始记录</span>
            </div>
            ${
              rec.userText
                ? `<div class="inline-group">
                    <button type="button" class="btn btn-sm btn-ghost" data-copy-rec-natural="${escapeHtml(rec.id)}">复制原词</button>
                    <button type="button" class="btn btn-sm" data-reuse-rec-natural="${escapeHtml(rec.id)}">填入工坊</button>
                  </div>`
                : ''
            }
          </div>
          <p class="natural-lang-body ${rec.userText ? '' : 'is-empty'}">${escapeHtml(rec.userText || '（手动 / 导入记录，无自然语言原词）')}</p>
        </div>
        <div class="slot-list">
          ${(rec.variants || [])
            .map((v) => {
              const imgs = state.history.filter((h) => h.variantId === v.id);
              return `
                <div class="slot-card">
                  <div class="toolbar-row">
                    <input type="text" value="${escapeHtml(v.title || 'Tag 版本')}" data-var-title="${escapeHtml(v.id)}" data-rec-id="${escapeHtml(rec.id)}" style="max-width: 240px; font-weight: 600;" />
                    <div class="inline-group">
                      <button type="button" class="btn btn-sm" data-save-variant="${escapeHtml(v.id)}" data-rec-id="${escapeHtml(rec.id)}">保存修改</button>
                      <button type="button" class="btn btn-sm btn-primary" data-render-variant="${escapeHtml(v.id)}" data-rec-id="${escapeHtml(rec.id)}">以此版本生图</button>
                    </div>
                  </div>
                  <textarea rows="2" data-var-tags="${escapeHtml(v.id)}">${escapeHtml(v.llmTags || '')}</textarea>
                  ${
                    imgs.length
                      ? `<div class="filmstrip">${imgs
                          .map(
                            (img) => `
                            <button type="button" class="film-thumb" data-open-art="${escapeHtml(img.id)}">
                              <img src="${escapeHtml(img.url)}" loading="lazy" alt="" />
                            </button>`,
                          )
                          .join('')}</div>`
                      : ''
                  }
                </div>
              `;
            })
            .join('')}
        </div>
      </article>
    `,
    )
    .join('');
}

/* Lightbox v3.0 (Zoom/Pan Reader + Natural Lang Panel + Tag Weight Chips) */

function getLightboxViewportSize() {
  const vp = document.getElementById('lb-viewport');
  if (!vp) return { vw: 800, vh: 640 };
  const rect = vp.getBoundingClientRect();
  return { vw: Math.max(120, rect.width), vh: Math.max(120, rect.height) };
}

function clampLightboxPan() {
  if (!lbView.natW || !lbView.natH) return;
  const { vw, vh } = getLightboxViewportSize();
  const dispW = lbView.natW * lbView.scale;
  const dispH = lbView.natH * lbView.scale;
  const bottomBarAllowance = 72;

  if (dispW <= vw - 16) {
    lbView.panX = 0;
  } else {
    const maxPanX = (dispW - vw) / 2 + 24;
    lbView.panX = Math.max(-maxPanX, Math.min(maxPanX, lbView.panX));
  }

  if (dispH <= vh - 80) {
    lbView.panY = Math.max(-24, Math.min(10, lbView.panY));
  } else {
    const maxDown = (dispH - vh) / 2 + 24;
    const maxUp = (dispH - vh) / 2 + bottomBarAllowance;
    lbView.panY = Math.max(-maxUp, Math.min(maxDown, lbView.panY));
  }
}

function updateLightboxTransform() {
  const img = document.getElementById('lb-image');
  const vp = document.getElementById('lb-viewport');
  const pctBtn = document.getElementById('btn-lb-zoom-reset');
  if (!img) return;

  img.style.transform = `translate3d(${lbView.panX.toFixed(1)}px, ${lbView.panY.toFixed(1)}px, 0) scale(${lbView.scale.toFixed(4)})`;

  if (pctBtn) {
    pctBtn.textContent = `${Math.round(lbView.scale * 100)}%`;
  }

  if (vp) {
    const { vw, vh } = getLightboxViewportSize();
    const isOverflowing =
      lbView.natW * lbView.scale > vw + 2 || lbView.natH * lbView.scale > vh + 2;
    const isZoomed = lbView.mode !== 'fit' && (lbView.scale > lbView.fitScale * 1.03 || isOverflowing);
    vp.classList.toggle('is-zoomed', isZoomed);
  }

  const setActive = (id, active) => document.getElementById(id)?.classList.toggle('is-active', active);
  setActive('btn-lb-zoom-fit', lbView.mode === 'fit');
  setActive('btn-lb-zoom-width', lbView.mode === 'width');
  setActive('btn-lb-zoom-actual', lbView.mode === 'actual');
  setActive('btn-lb-toggle-inspector', lbView.expanded);
}

function computeLightboxFitScale() {
  if (!lbView.natW || !lbView.natH) return 1;
  const { vw, vh } = getLightboxViewportSize();
  const s = Math.min((vw - 32) / lbView.natW, (vh - 76) / lbView.natH, 2.5);
  return Math.max(LB_MIN_SCALE, s);
}

function applyLightboxPreset(mode = 'fit', anchorClient = null) {
  if (!lbView.natW || !lbView.natH) return;
  const { vw, vh } = getLightboxViewportSize();
  lbView.fitScale = computeLightboxFitScale();
  lbView.mode = mode;

  if (mode === 'fit') {
    lbView.scale = lbView.fitScale;
    lbView.panX = 0;
    lbView.panY = -12;
  } else if (mode === 'width') {
    const widthScale = Math.min(4.0, Math.max(LB_MIN_SCALE, (vw - 44) / lbView.natW));
    lbView.scale = widthScale;
    lbView.panX = 0;
    const dispH = lbView.natH * widthScale;
    if (anchorClient && dispH > vh - 40) {
      const vpRect = document.getElementById('lb-viewport')?.getBoundingClientRect();
      if (vpRect) {
        const relY = anchorClient.y - (vpRect.top + vpRect.height / 2);
        const oldScale = lbView.fitScale || 1;
        lbView.panY = -((relY + 12) / oldScale) * widthScale;
      } else {
        lbView.panY = dispH / 2 - vh / 2 + 20;
      }
    } else if (dispH > vh - 40) {
      lbView.panY = dispH / 2 - vh / 2 + 20;
    } else {
      lbView.panY = -12;
    }
  } else if (mode === 'actual') {
    lbView.scale = 1;
    lbView.panX = 0;
    lbView.panY = lbView.natH > vh - 40 ? lbView.natH / 2 - vh / 2 + 20 : -12;
  }

  clampLightboxPan();
  updateLightboxTransform();
}

function zoomLightboxAt(targetScale, clientX = null, clientY = null) {
  if (!lbView.natW || !lbView.natH) return;
  const vp = document.getElementById('lb-viewport');
  const nextScale = Math.max(LB_MIN_SCALE, Math.min(LB_MAX_SCALE, targetScale));
  const oldScale = lbView.scale || 1;
  if (Math.abs(nextScale - oldScale) < 0.0005) return;

  if (vp && clientX !== null && clientY !== null) {
    const rect = vp.getBoundingClientRect();
    const cx = clientX - (rect.left + rect.width / 2);
    const cy = clientY - (rect.top + rect.height / 2);
    lbView.panX = cx - ((cx - lbView.panX) / oldScale) * nextScale;
    lbView.panY = cy - ((cy - lbView.panY) / oldScale) * nextScale;
  } else {
    lbView.panX = (lbView.panX / oldScale) * nextScale;
    lbView.panY = (lbView.panY / oldScale) * nextScale;
  }

  lbView.scale = nextScale;
  lbView.mode = Math.abs(nextScale - lbView.fitScale) < 0.01 ? 'fit' : 'free';
  clampLightboxPan();
  updateLightboxTransform();
}

function toggleLightboxInspector() {
  const grid = document.getElementById('lb-grid');
  lbView.expanded = !lbView.expanded;
  grid?.classList.toggle('is-stage-expanded', lbView.expanded);
  const toggleBtn = document.getElementById('btn-lb-toggle-inspector');
  if (toggleBtn) toggleBtn.textContent = lbView.expanded ? '展开详情' : '全宽';
  requestAnimationFrame(() => {
    if (lbView.mode === 'fit' || lbView.mode === 'width') {
      applyLightboxPreset(lbView.mode);
    } else {
      lbView.fitScale = computeLightboxFitScale();
      clampLightboxPan();
      updateLightboxTransform();
    }
  });
}

function syncLightboxNaturalLanguagePanel(item) {
  const meta = resolveItemNaturalMeta(item);
  lightboxNaturalMeta = meta;

  const titleEl = document.getElementById('lb-title');
  const badgeEl = document.getElementById('lb-natural-badge');
  const textEl = document.getElementById('lb-user-text');
  const copyBtn = document.getElementById('btn-lb-copy-natural');
  const reuseBtn = document.getElementById('btn-lb-reuse-natural');

  if (titleEl) {
    titleEl.textContent = meta.displayTitle;
    titleEl.title = meta.displayTitle;
  }
  if (badgeEl) {
    badgeEl.className = meta.badgeClass;
    badgeEl.textContent = meta.sourceLabel;
  }
  if (textEl) {
    textEl.value = meta.naturalText;
    textEl.placeholder = meta.isDirectTags
      ? '该作品采用「跳过 LLM 直出 Tags」方式生成，未记录自然语言输入。'
      : '该作品未记录自然语言输入。';
  }
  if (copyBtn) copyBtn.disabled = !meta.naturalText;
  if (reuseBtn) reuseBtn.disabled = !meta.refillText;
}

export function openLightbox(itemId) {
  const item = state.history.find((h) => h.id === itemId);
  const dialog = document.getElementById('lightbox-dialog');
  if (!item || !dialog) return;

  lightboxItemId = item.id;
  syncLightboxNaturalLanguagePanel(item);

  document.getElementById('lb-prompt-edit').value = item.prompt || '';
  document.getElementById('lb-neg-edit').value = item.negativePrompt || '';
  document.getElementById('lb-album-select').value = item.albumId || '';

  const dl = document.getElementById('btn-lb-download');
  dl.href = item.url;
  dl.download = item.filename;

  const setCoverBtn = document.getElementById('btn-lb-set-cover');
  if (setCoverBtn) setCoverBtn.disabled = !item.albumId;

  const badges = [
    item.model,
    item.width && item.height ? `${item.width}×${item.height}` : '',
    item.steps ? `Steps ${item.steps}` : '',
    item.scale !== undefined ? `CFG ${item.scale}` : '',
    item.sampler || '',
    item.seed !== undefined ? `Seed ${item.seed}` : '',
    item.action === 'img2img' ? 'Img2Img' : '',
    item.referenceCount > 0 ? `PreciseRef ×${item.referenceCount}` : '',
  ].filter(Boolean);

  document.getElementById('lb-meta-badges').innerHTML = badges
    .map((b) => `<span class="badge">${escapeHtml(b)}</span>`)
    .join('');

  const mSel = document.getElementById('lb-rerender-model');
  if (mSel && item.model && Array.from(mSel.options).some((o) => o.value === item.model)) {
    mSel.value = item.model;
  }

  document.getElementById('lb-use-source-i2i').checked = false;
  document.getElementById('lb-i2i-controls').hidden = true;

  lightboxCharacters = (Array.isArray(item.characters) ? item.characters : []).map((c) => ({
    name: c.name || '',
    prompt: c.prompt || '',
    uc: c.uc || '',
    center: { x: c.center?.x ?? 0.5, y: c.center?.y ?? 0.5 },
  }));

  renderLightboxWeightChips();
  renderLightboxCharacters();

  if (!dialog.open) dialog.showModal();

  const img = document.getElementById('lb-image');
  if (img) {
    lbView.natW = Number(item.width) || 0;
    lbView.natH = Number(item.height) || 0;
    img.style.transform = 'none';
    const onImgReady = () => {
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        lbView.natW = img.naturalWidth;
        lbView.natH = img.naturalHeight;
      }
      applyLightboxPreset('fit');
    };
    img.onload = onImgReady;
    img.src = item.url;
    if (img.complete && img.naturalWidth > 0) {
      requestAnimationFrame(onImgReady);
    } else if (lbView.natW && lbView.natH) {
      requestAnimationFrame(() => applyLightboxPreset('fit'));
    }
  }
}

function stepLightbox(offset) {
  if (!lightboxItemId) return;
  const list = getFilteredHistory();
  const source = list.length ? list : state.history;
  const idx = source.findIndex((i) => i.id === lightboxItemId);
  if (idx < 0 || source.length <= 1) return;
  const next = source[(idx + offset + source.length) % source.length];
  if (next) openLightbox(next.id);
}

function renderLightboxWeightChips() {
  const container = document.getElementById('lb-weight-chips');
  const promptEl = document.getElementById('lb-prompt-edit');
  if (!container || !promptEl) return;

  const tags = splitPromptTags(promptEl.value);
  if (!tags.length) {
    container.innerHTML = `<span class="help-text">无可用正向 Tag</span>`;
    return;
  }

  container.innerHTML = tags
    .map((raw, idx) => {
      const { core, weight } = parseTagWeight(raw);
      const isWeighted = Math.abs(weight - 1.0) >= 0.01;
      return `
        <span class="weight-chip ${isWeighted ? 'is-weighted' : ''}">
          <button type="button" data-chip-step="-0.05" data-chip-idx="${idx}" title="降低权重 -0.05">−</button>
          <span>${escapeHtml(core)}${isWeighted ? ` <strong class="mono">${weight.toFixed(2)}</strong>` : ''}</span>
          <button type="button" data-chip-step="0.05" data-chip-idx="${idx}" title="提高权重 +0.05">+</button>
        </span>
      `;
    })
    .join('');
}

function renderLightboxCharacters() {
  const box = document.getElementById('lb-characters-editor');
  if (!box) return;
  if (lightboxCharacters.length === 0) {
    box.innerHTML = `<span class="help-text">当前作品无独立角色提示词层（可点右上角「+ 加角色层」补充局部多角色控制）。</span>`;
    return;
  }
  box.innerHTML = lightboxCharacters
    .map(
      (ch, idx) => `
      <div class="slot-card">
        <div class="inline-group" style="justify-content: space-between;">
          <input type="text" data-lb-char="name" data-idx="${idx}" value="${escapeHtml(ch.name)}" placeholder="角色 ${idx + 1}" style="max-width: 120px;" />
          <div class="inline-group">
            <span class="help-text">X/Y:</span>
            <input type="number" min="0" max="1" step="0.05" data-lb-coord="x" data-idx="${idx}" value="${Number(ch.center.x).toFixed(2)}" style="width: 66px;" />
            <input type="number" min="0" max="1" step="0.05" data-lb-coord="y" data-idx="${idx}" value="${Number(ch.center.y).toFixed(2)}" style="width: 66px;" />
            <button type="button" class="btn btn-sm btn-danger" data-lb-del-char="${idx}">✕</button>
          </div>
        </div>
        <input type="text" data-lb-char="prompt" data-idx="${idx}" value="${escapeHtml(ch.prompt)}" placeholder="角色正向 Tags…" />
        <input type="text" data-lb-char="uc" data-idx="${idx}" value="${escapeHtml(ch.uc)}" placeholder="角色局部负面词（可选）" />
      </div>
    `,
    )
    .join('');
}

/* Prompt Favorites, Trash & LAN Sync Modals ------------------------------- */

function renderFavsModal() {
  const box = document.getElementById('favs-list-container');
  if (!box) return;
  if (state.promptFavs.length === 0) {
    box.innerHTML = `<p class="help-text">暂无收藏条目。</p>`;
    return;
  }
  box.innerHTML = state.promptFavs
    .map(
      (p) => `
      <div class="slot-card">
        <div class="panel-head">
          <strong>${escapeHtml(p.name)}</strong>
          <div class="inline-group">
            <button type="button" class="btn btn-sm btn-primary" data-apply-fav="${escapeHtml(p.id)}">填入工坊</button>
            <button type="button" class="btn btn-sm btn-danger" data-del-fav="${escapeHtml(p.id)}">删除</button>
          </div>
        </div>
        <p class="help-text">${escapeHtml(p.positive || '')}</p>
      </div>
    `,
    )
    .join('');
}

function renderTrashModal() {
  const box = document.getElementById('trash-grid-container');
  if (!box) return;
  if (state.trash.length === 0) {
    box.innerHTML = `<p class="help-text" style="grid-column: 1 / -1;">回收站是空的。</p>`;
    return;
  }
  box.innerHTML = state.trash
    .map(
      (t) => `
      <article class="art-card">
        <div class="art-thumb-wrap">
          <img src="${escapeHtml(t.url)}" alt="" loading="lazy" />
        </div>
        <div style="padding: 6px; display: flex; gap: 4px;">
          <button type="button" class="btn btn-sm btn-primary" data-restore-trash="${escapeHtml(t.id)}" style="flex: 1;">恢复</button>
          <button type="button" class="btn btn-sm btn-danger" data-purge-trash="${escapeHtml(t.id)}">彻底删</button>
        </div>
      </article>
    `,
    )
    .join('');
}

async function openSyncModal() {
  const modal = document.getElementById('sync-modal');
  if (!modal) return;
  try {
    const { status } = await api('GET', '/api/sync/status');
    document.getElementById('sync-enabled').checked = Boolean(status.enabled);
    document.getElementById('sync-device-name').value = status.deviceName || '';
    document.getElementById('sync-listen-port').value = String(status.port || 3801);
    document.getElementById('sync-auth-token').value = status.token || '';

    const addrEl = document.getElementById('sync-local-addresses');
    const addrs = (status.addresses || []).map((ip) => `http://${ip}:${status.port}`).join('  |  ');
    addrEl.textContent = addrs
      ? `本机局域网同步地址：${addrs}${status.lastSyncAt ? `（上次同步：${formatTime(status.lastSyncAt)}）` : ''}`
      : '未检测到局域网 IPv4 地址';

    if (status.lastPeerUrl) {
      try {
        const u = new URL(status.lastPeerUrl);
        document.getElementById('sync-peer-host').value = u.hostname;
        document.getElementById('sync-peer-port').value = u.port || '3801';
      } catch {
        document.getElementById('sync-peer-host').value = status.lastPeerUrl;
      }
    }
    modal.showModal();
  } catch (error) {
    toast(error.message, 'error');
  }
}

/* Settings Views (LLM Presets & NAI Presets) + Prompt Block Editor -------- */

function updatePresetBadge(badgeId, presets, selectedId) {
  const badge = document.getElementById(badgeId);
  if (!badge) return;
  const found = (presets || []).find((p) => p.id === selectedId);
  if (found) {
    badge.className = 'badge badge-ok';
    badge.textContent = `当前：${found.name}`;
  } else {
    badge.className = 'badge';
    badge.textContent = '未绑定预设';
  }
}

function syncSettingsNaiSizePresetDropdown() {
  const w = Number(document.getElementById('set-nai-width')?.value) || 832;
  const h = Number(document.getElementById('set-nai-height')?.value) || 1216;
  const key = `${w}x${h}`;
  const presetEl = document.getElementById('set-nai-size-preset');
  if (!presetEl) return;
  presetEl.value = Array.from(presetEl.options).some((o) => o.value === key) ? key : 'custom';
}

function applySettingsNaiModelCapabilityUI() {
  const modelId = document.getElementById('set-nai-model')?.value || 'nai-diffusion-5-full';
  const cap = (state.capabilities.models || []).find((m) => m.id === modelId);
  const stepsEl = document.getElementById('set-nai-steps');
  const samplerEl = document.getElementById('set-nai-sampler');
  const nsEl = document.getElementById('set-nai-noise-schedule');
  const transEl = document.getElementById('set-nai-transparent-bg');
  const hintEl = document.getElementById('set-nai-model-lock-hint');

  const locks = [];
  if (cap?.lockedSteps && stepsEl) {
    stepsEl.value = String(cap.lockedSteps);
    stepsEl.disabled = true;
    locks.push(`锁定 ${cap.lockedSteps} 步`);
  } else if (stepsEl) {
    stepsEl.disabled = false;
  }
  if (cap?.lockedSampler && samplerEl) {
    samplerEl.value = cap.lockedSampler;
    samplerEl.disabled = true;
    locks.push(`锁定 ${cap.lockedSampler}`);
  } else if (samplerEl) {
    samplerEl.disabled = false;
  }
  if (cap?.lockedNoiseSchedule && nsEl) {
    nsEl.value = cap.lockedNoiseSchedule;
    nsEl.disabled = true;
    locks.push(`锁定 ${cap.lockedNoiseSchedule}`);
  } else if (nsEl) {
    nsEl.disabled = false;
  }
  if (transEl) {
    transEl.disabled = cap ? !cap.supportsTransparentBackground : false;
    if (cap && !cap.supportsTransparentBackground) transEl.checked = false;
  }
  if (hintEl) {
    if (locks.length) {
      hintEl.textContent = locks.join(' / ');
      hintEl.hidden = false;
    } else {
      hintEl.hidden = true;
    }
  }
}

function fillNaiPresetFormFields(source) {
  if (!source) return;
  const setVal = (id, v) => {
    const el = document.getElementById(id);
    if (el && v !== undefined && v !== null) el.value = String(v);
  };
  const setChk = (id, v) => {
    const el = document.getElementById(id);
    if (el) el.checked = Boolean(v);
  };

  setVal('set-nai-model', source.model);
  setVal('set-nai-width', source.width);
  setVal('set-nai-height', source.height);
  setVal('set-nai-steps', source.steps);
  setVal('set-nai-scale', source.scale);
  setVal('set-nai-sampler', source.sampler);
  setVal('set-nai-noise-schedule', source.noiseSchedule);
  setVal('set-nai-cfg-rescale', source.cfgRescale);
  setVal('set-nai-seed', source.seed);
  setVal('set-nai-quality-preset', source.qualityPresetId);
  setVal('set-nai-uc-preset', source.ucPresetId);
  setChk('set-nai-variety-boost', source.varietyBoost);
  setChk('set-nai-transparent-bg', source.transparentBackground);
  setChk('set-nai-legacy-quality', source.qualityToggle);
  setVal('set-nai-artist-prompt', source.artistPrompt ?? '');
  setVal('set-nai-base-positive', source.basePositive ?? '');
  setVal('set-nai-negative-prompt', source.negativePrompt ?? '');

  syncSettingsNaiSizePresetDropdown();
  applySettingsNaiModelCapabilityUI();
}

function collectNaiPresetFieldsFromForm() {
  return {
    model: document.getElementById('set-nai-model')?.value || 'nai-diffusion-5-full',
    width: Number(document.getElementById('set-nai-width')?.value) || 832,
    height: Number(document.getElementById('set-nai-height')?.value) || 1216,
    steps: Number(document.getElementById('set-nai-steps')?.value) || 28,
    scale: Number(document.getElementById('set-nai-scale')?.value) || 5,
    sampler: document.getElementById('set-nai-sampler')?.value || 'k_euler_ancestral',
    noiseSchedule: document.getElementById('set-nai-noise-schedule')?.value || 'karras',
    cfgRescale: Number(document.getElementById('set-nai-cfg-rescale')?.value) || 0,
    seed: Number(document.getElementById('set-nai-seed')?.value ?? -1),
    qualityPresetId: document.getElementById('set-nai-quality-preset')?.value || 'standard',
    ucPresetId: document.getElementById('set-nai-uc-preset')?.value || 'heavy',
    varietyBoost: Boolean(document.getElementById('set-nai-variety-boost')?.checked),
    transparentBackground: Boolean(document.getElementById('set-nai-transparent-bg')?.checked),
    qualityToggle: Boolean(document.getElementById('set-nai-legacy-quality')?.checked),
    artistPrompt: document.getElementById('set-nai-artist-prompt')?.value || '',
    basePositive: document.getElementById('set-nai-base-positive')?.value || '',
    negativePrompt: document.getElementById('set-nai-negative-prompt')?.value || '',
  };
}

function collectLlmFormPayload() {
  return {
    baseUrl: document.getElementById('set-llm-baseurl')?.value?.trim() || '',
    apiKey: document.getElementById('set-llm-apikey')?.value?.trim() || '',
    model: document.getElementById('set-llm-model')?.value?.trim() || '',
    temperature: Number(document.getElementById('set-llm-temp')?.value),
    topP: Number(document.getElementById('set-llm-topp')?.value),
    maxTokens: Number(document.getElementById('set-llm-maxtokens')?.value),
    reasoningEffort: document.getElementById('set-llm-reasoning')?.value || '',
    timeoutSeconds: Number(document.getElementById('set-llm-timeout')?.value),
    availableModels: [...currentLlmModels],
    availableModelsBaseUrl: document.getElementById('set-llm-baseurl')?.value?.trim() || '',
    structuredOutput: Boolean(document.getElementById('set-structured-output')?.checked),
    activeSkills: Array.isArray(state.config?.llm?.activeSkills)
      ? [...state.config.llm.activeSkills]
      : [...(state.promptPresets.activeSkills || [])],
    promptBlocks: editingBlocks.map((b) => ({ ...b })),
  };
}

function renderLlmModelPicker() {
  const toggleBtn = document.getElementById('btn-toggle-llm-models');
  const summaryEl = document.getElementById('llm-model-picker-summary');
  const listEl = document.getElementById('llm-model-list');
  const filterQ = (document.getElementById('llm-model-filter')?.value || '').trim().toLowerCase();
  const activeModel = (document.getElementById('set-llm-model')?.value || '').trim();

  if (toggleBtn) {
    const pickerHidden = document.getElementById('llm-model-picker')?.hidden !== false;
    toggleBtn.textContent = `${pickerHidden ? '▾' : '▴'} 列表 (${currentLlmModels.length})`;
  }

  const filtered = filterQ
    ? currentLlmModels.filter((m) => m.toLowerCase().includes(filterQ))
    : currentLlmModels;

  if (summaryEl) {
    summaryEl.textContent = filterQ
      ? `筛选匹配 ${filtered.length} / ${currentLlmModels.length} 个模型（不受上方输入框影响）`
      : `共 ${currentLlmModels.length} 个可用模型（不受上方输入框影响）`;
  }

  if (!listEl) return;
  if (currentLlmModels.length === 0) {
    listEl.innerHTML = `<p class="help-text" style="padding: 6px;">暂未拉取模型列表，请点击右侧「拉取列表」。</p>`;
    return;
  }
  if (filtered.length === 0) {
    listEl.innerHTML = `<p class="help-text" style="padding: 6px;">筛选词下没有匹配模型，可清空上方筛选框查看全部。</p>`;
    return;
  }

  listEl.innerHTML = filtered
    .map((m) => {
      const isActive = m === activeModel;
      return `<button type="button" class="llm-model-chip ${isActive ? 'is-active' : ''}" data-pick-llm-model="${escapeHtml(m)}">
        <span style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(m)}</span>
        ${isActive ? '<span class="llm-model-chip-mark">✓ 当前</span>' : ''}
      </button>`;
    })
    .join('');
}

function syncLlmPresetDropdown(cfg) {
  const presets = cfg?.llm?.presets || [];
  selectedLlmPresetId = matchActiveLlmPresetId(cfg);
  writeStoredPresetId(ACTIVE_LLM_PRESET_KEY, selectedLlmPresetId);

  const sel = document.getElementById('set-llm-preset-select');
  if (sel) {
    sel.innerHTML =
      `<option value="">（当前配置 / 未绑定预设）</option>` +
      presets
        .map(
          (p) =>
            `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)} (${escapeHtml(p.model)})</option>`,
        )
        .join('');
    sel.value = selectedLlmPresetId;
  }
  updatePresetBadge('llm-preset-status-badge', presets, selectedLlmPresetId);
}

function syncNaiPresetDropdown(cfg) {
  const presets = cfg?.novelai?.presets || [];
  selectedNaiPresetId = matchActiveNaiPresetId(cfg);
  writeStoredPresetId(ACTIVE_NAI_PRESET_KEY, selectedNaiPresetId);

  const sel = document.getElementById('set-nai-preset-select');
  if (sel) {
    sel.innerHTML =
      `<option value="">（当前参数 / 未绑定预设）</option>` +
      presets
        .map(
          (p) =>
            `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)} (${escapeHtml(p.model)})</option>`,
        )
        .join('');
    sel.value = selectedNaiPresetId;
  }
  updatePresetBadge('nai-preset-status-badge', presets, selectedNaiPresetId);
  emit('nai:presets-changed', { activeId: selectedNaiPresetId });
}

export function syncSettingsFromConfig() {
  const cfg = state.config;
  if (!cfg) return;

  const setVal = (id, v) => {
    const el = document.getElementById(id);
    if (el && v !== undefined && v !== null) el.value = String(v);
  };

  setVal('set-llm-baseurl', cfg.llm.baseUrl);
  setVal('set-llm-apikey', cfg.llm.apiKey);
  setVal('set-llm-model', cfg.llm.model);
  setVal('set-llm-temp', cfg.llm.temperature);
  setVal('set-llm-topp', cfg.llm.topP);
  setVal('set-llm-maxtokens', cfg.llm.maxTokens);
  setVal('set-llm-reasoning', cfg.llm.reasoningEffort || '');
  setVal('set-llm-timeout', cfg.llm.timeoutSeconds);

  setVal('set-nai-baseurl', cfg.novelai.baseUrl);
  setVal('set-nai-apikey', cfg.novelai.apiKey);
  setVal('set-nai-timeout', cfg.novelai.timeoutSeconds);
  fillNaiPresetFormFields(cfg.novelai);

  currentLlmModels = Array.isArray(cfg.llm.availableModels) ? [...cfg.llm.availableModels] : [];
  renderLlmModelPicker();

  syncLlmPresetDropdown(cfg);
  syncNaiPresetDropdown(cfg);

  const promptPresetSel = document.getElementById('set-prompt-preset-select');
  if (promptPresetSel) {
    promptPresetSel.innerHTML =
      `<option value="">（当前自定义提示词块）</option>` +
      state.promptPresets.presets
        .map(
          (p) =>
            `<option value="${escapeHtml(p.id)}">${p.builtin ? '★ [内置] ' : ''}${escapeHtml(p.name)}</option>`,
        )
        .join('');
    const targetId = state.promptPresets.activeId || cfg.llm.activePromptPresetId || '';
    promptPresetSel.value = Array.from(promptPresetSel.options).some((o) => o.value === targetId)
      ? targetId
      : '';
    updateSettingsPromptPresetDesc(promptPresetSel.value);
  }

  const structEl = document.getElementById('set-structured-output');
  if (structEl) structEl.checked = Boolean(cfg.llm.structuredOutput);

  renderSettingsSkillChips();
  editingBlocks = (cfg.llm.promptBlocks || []).map((b) => ({ ...b }));
  renderPromptBlocksEditor();
}

function updateSettingsPromptPresetDesc(presetId) {
  const descEl = document.getElementById('set-prompt-preset-desc');
  if (!descEl) return;
  const found = state.promptPresets.presets.find((p) => p.id === presetId);
  if (found?.description) {
    descEl.textContent = found.description;
    descEl.hidden = false;
  } else {
    descEl.textContent = '';
    descEl.hidden = true;
  }
}

function renderSettingsSkillChips() {
  const box = document.getElementById('settings-skill-chips');
  if (!box) return;
  const skills = Array.isArray(state.promptPresets.skills) ? state.promptPresets.skills : [];
  const activeList = Array.isArray(state.config?.llm?.activeSkills)
    ? state.config.llm.activeSkills
    : state.promptPresets.activeSkills || [];
  const activeSet = new Set(activeList);
  if (!skills.length) {
    box.innerHTML = `<span class="help-text">暂无可选技能模块。</span>`;
    return;
  }
  box.innerHTML = skills
    .map((sk) => {
      const active = activeSet.has(sk.id);
      const isNsfw = sk.id === 'nsfw_explicit';
      return `<button type="button" class="skill-chip ${active ? 'is-active' : ''} ${isNsfw ? 'is-nsfw' : ''}" data-settings-toggle-skill="${escapeHtml(sk.id)}" aria-pressed="${active ? 'true' : 'false'}" title="${escapeHtml(sk.description || sk.label)}">${active ? '✓ ' : '+ '}${escapeHtml(sk.label)}</button>`;
    })
    .join('');
}

function renderPromptBlocksEditor() {
  const box = document.getElementById('prompt-blocks-list');
  if (!box) return;
  if (editingBlocks.length === 0) {
    box.innerHTML = `<p class="help-text">当前无系统提示词块（将仅向 LLM 发送用户输入与输出格式契约）。</p>`;
    return;
  }
  box.innerHTML = editingBlocks
    .map(
      (b, idx) => `
      <div class="slot-card">
        <div class="toolbar-row">
          <div class="inline-group" style="flex-wrap: wrap;">
            <label class="check-row">
              <input type="checkbox" data-blk-field="enabled" data-idx="${idx}" ${b.enabled !== false ? 'checked' : ''} />
              <span>启用 #${idx + 1}</span>
            </label>
            <select data-blk-field="role" data-idx="${idx}" style="width: 120px;">
              <option value="system" ${b.role === 'system' ? 'selected' : ''}>system</option>
              <option value="user" ${b.role === 'user' ? 'selected' : ''}>user</option>
              <option value="assistant" ${b.role === 'assistant' ? 'selected' : ''}>assistant</option>
            </select>
            <select data-blk-field="position" data-idx="${idx}" style="width: 150px;">
              <option value="before" ${b.position !== 'after' ? 'selected' : ''}>用户输入之前</option>
              <option value="after" ${b.position === 'after' ? 'selected' : ''}>用户输入之后</option>
            </select>
          </div>
          <div class="inline-group">
            <button type="button" class="btn btn-sm btn-ghost" data-blk-move="-1" data-idx="${idx}" ${idx === 0 ? 'disabled' : ''}>↑</button>
            <button type="button" class="btn btn-sm btn-ghost" data-blk-move="1" data-idx="${idx}" ${idx === editingBlocks.length - 1 ? 'disabled' : ''}>↓</button>
            <button type="button" class="btn btn-sm btn-danger" data-blk-del="${idx}">删除</button>
          </div>
        </div>
        <textarea rows="4" data-blk-field="content" data-idx="${idx}">${escapeHtml(b.content || '')}</textarea>
      </div>
    `,
    )
    .join('');
}

export async function refreshDiagnosticsPanel() {
  const box = document.getElementById('settings-diag-list');
  if (!box) return;
  try {
    const data = await api('GET', '/api/nai/diagnostics');
    const items = data.items || [];
    if (!items.length) {
      box.innerHTML = `<p class="help-text">暂无诊断记录。</p>`;
      return;
    }
    box.innerHTML = items
      .slice(0, 15)
      .map(
        (d) => `
        <div class="queue-row ${d.ok === false ? 'is-error' : ''}">
          <div class="inline-group" style="justify-content: space-between;">
            <strong>${escapeHtml(d.model || 'NovelAI')} · ${escapeHtml(d.transport || '')}</strong>
            <span class="mono help-text">${d.durationMs ? `${d.durationMs}ms` : ''} ${escapeHtml(formatTime(d.at || d.createdAt))}</span>
          </div>
          <span class="help-text">${escapeHtml(d.error || d.summary || (d.ok ? '请求成功' : '请求异常'))}</span>
        </div>
      `,
      )
      .join('');
  } catch {
    // ignore
  }
}

/* Initialization ---------------------------------------------------------- */

export function initGalleryAndSettings() {
  // Gallery toolbar & filters
  document.getElementById('gallery-search-input')?.addEventListener('input', renderGallery);

  const toolsToggleBtn = document.getElementById('btn-gallery-tools-toggle');
  const toolsDrawer = document.getElementById('gallery-tools-drawer');
  const setToolsOpen = (open) => {
    if (!toolsDrawer) return;
    toolsDrawer.classList.toggle('is-open', open);
    if (toolsToggleBtn) {
      toolsToggleBtn.classList.toggle('is-active', open);
      toolsToggleBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    }
  };
  toolsToggleBtn?.addEventListener('click', () => {
    setToolsOpen(!toolsDrawer?.classList.contains('is-open'));
  });
  toolsDrawer?.addEventListener('click', (e) => {
    if (e.target.closest('button') && window.innerWidth <= 820) {
      setToolsOpen(false);
    }
  });

  document.getElementById('btn-gallery-mode-images')?.addEventListener('click', (e) => {
    galleryViewMode = 'images';
    e.currentTarget.classList.add('is-active');
    document.getElementById('btn-gallery-mode-records')?.classList.remove('is-active');
    renderGallery();
  });

  document.getElementById('btn-gallery-mode-records')?.addEventListener('click', (e) => {
    galleryViewMode = 'records';
    e.currentTarget.classList.add('is-active');
    document.getElementById('btn-gallery-mode-images')?.classList.remove('is-active');
    renderGallery();
  });

  document.getElementById('btn-gallery-compact')?.addEventListener('click', (e) => {
    compactMode = !compactMode;
    e.currentTarget.classList.toggle('btn-primary', compactMode);
    renderGallery();
  });

  document.getElementById('btn-gallery-select-mode')?.addEventListener('click', (e) => {
    batchMode = !batchMode;
    if (!batchMode) selectedIds.clear();
    e.currentTarget.classList.toggle('btn-primary', batchMode);
    renderGallery();
  });

  document.getElementById('gallery-album-chips')?.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-album-chip]');
    if (!chip) return;
    activeAlbumFilter = chip.dataset.albumChip;
    renderGallery();
  });

  // Album CRUD
  document.getElementById('btn-create-album')?.addEventListener('click', async () => {
    const name = await askPrompt('新建画册', '请输入画册名称（将在 outputs/albums 下创建物理文件夹）：');
    if (!name) return;
    try {
      const res = await api('POST', '/api/albums', { name });
      state.albums = res.albums || [];
      activeAlbumFilter = res.album.id;
      emit('state:albums');
      renderGallery();
      toast(`画册「${res.album.name}」已创建。`, 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  document.getElementById('btn-rename-album')?.addEventListener('click', async () => {
    const album = state.albums.find((a) => a.id === activeAlbumFilter);
    if (!album) return;
    const name = await askPrompt('重命名画册', '输入新画册名称：', album.name);
    if (!name) return;
    try {
      const res = await api('POST', `/api/albums/${encodeURIComponent(album.id)}`, { name });
      state.albums = res.albums || [];
      emit('state:albums');
      renderGallery();
      toast('画册已重命名。', 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  document.getElementById('btn-delete-album')?.addEventListener('click', async () => {
    const album = state.albums.find((a) => a.id === activeAlbumFilter);
    if (!album) return;
    const ok = await askConfirm(
      '删除画册',
      `确定删除画册「${album.name}」吗？画册内的作品不会丢失，会自动移回「未分类」。`,
    );
    if (!ok) return;
    try {
      await api('DELETE', `/api/albums/${encodeURIComponent(album.id)}`);
      activeAlbumFilter = '__all__';
      emit('gallery:reload');
      toast('画册已删除，作品已安全移回未分类。', 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  // Gallery Grid click delegation
  document.getElementById('gallery-grid')?.addEventListener('click', (e) => {
    const selBtn = e.target.closest('[data-toggle-sel]');
    if (selBtn) {
      e.stopPropagation();
      const id = selBtn.dataset.toggleSel;
      if (selectedIds.has(id)) selectedIds.delete(id);
      else selectedIds.add(id);
      renderGallery();
      return;
    }
    const openWrap = e.target.closest('[data-open-art]');
    if (openWrap) {
      const id = openWrap.dataset.openArt;
      if (batchMode) {
        if (selectedIds.has(id)) selectedIds.delete(id);
        else selectedIds.add(id);
        renderGallery();
      } else {
        openLightbox(id);
      }
    }
  });

  // Batch bar actions
  document.getElementById('btn-gallery-select-all')?.addEventListener('click', () => {
    getFilteredHistory().forEach((i) => selectedIds.add(i.id));
    renderGallery();
  });
  document.getElementById('btn-gallery-clear-sel')?.addEventListener('click', () => {
    selectedIds.clear();
    renderGallery();
  });
  document.getElementById('btn-gallery-batch-move')?.addEventListener('click', async () => {
    if (!selectedIds.size) return toast('请先勾选作品。', 'warn');
    const albumId = document.getElementById('gallery-batch-album')?.value || null;
    try {
      await api('POST', '/api/history/batch-album', { ids: [...selectedIds], albumId });
      selectedIds.clear();
      emit('gallery:reload');
      toast('已批量移动所选作品。', 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  });
  document.getElementById('btn-gallery-batch-zip')?.addEventListener('click', async () => {
    if (!selectedIds.size) return toast('请先勾选作品。', 'warn');
    try {
      await downloadFromApi(
        `/api/history/archive?ids=${encodeURIComponent([...selectedIds].join(','))}`,
        'nai-atelier-selected.zip',
      );
    } catch (error) {
      toast(error.message, 'error');
    }
  });
  document.getElementById('btn-gallery-batch-trash')?.addEventListener('click', async () => {
    if (!selectedIds.size) return toast('请先勾选作品。', 'warn');
    const ok = await askConfirm('批量移入回收站', `确定将选中的 ${selectedIds.size} 张作品移入回收站吗？`);
    if (!ok) return;
    try {
      await api('POST', '/api/history/batch-delete', { ids: [...selectedIds] });
      selectedIds.clear();
      emit('gallery:reload');
      toast('已移入回收站。', 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  // Archive & Metadata exports
  document.getElementById('btn-download-images-zip')?.addEventListener('click', async () => {
    try {
      const qs =
        activeAlbumFilter !== '__all__' && activeAlbumFilter !== '__uncat__'
          ? `?albumId=${encodeURIComponent(activeAlbumFilter)}`
          : '';
      await downloadFromApi(`/api/history/archive${qs}`, 'nai-atelier-images.zip');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  document.getElementById('btn-download-meta-zip')?.addEventListener('click', async () => {
    try {
      await downloadFromApi('/api/metadata/archive', 'nai-atelier-metadata.zip');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  document.getElementById('btn-sync-png-meta')?.addEventListener('click', async () => {
    try {
      const res = await api('POST', '/api/metadata/sync', {});
      toast(`已完成内嵌元数据同步：${res.synced}/${res.total} 张作品。`, 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  // Records actions
  document.getElementById('records-list')?.addEventListener('click', async (e) => {
    const copyNatBtn = e.target.closest('[data-copy-rec-natural]');
    if (copyNatBtn) {
      const rec = state.records.find((r) => r.id === copyNatBtn.dataset.copyRecNatural);
      if (rec?.userText) {
        const ok = await copyTextToClipboard(rec.userText);
        toast(ok ? '已复制自然语言原词。' : '复制失败，请手动选中复制。', ok ? 'success' : 'warn');
      }
      return;
    }
    const reuseNatBtn = e.target.closest('[data-reuse-rec-natural]');
    if (reuseNatBtn) {
      const rec = state.records.find((r) => r.id === reuseNatBtn.dataset.reuseRecNatural);
      if (rec?.userText) {
        emit('studio:reuse-natural', { text: rec.userText });
      }
      return;
    }
    const openThumb = e.target.closest('[data-open-art]');
    if (openThumb) {
      openLightbox(openThumb.dataset.openArt);
      return;
    }
    const rerollBtn = e.target.closest('[data-reroll-record]');
    if (rerollBtn) {
      try {
        await api('POST', '/api/jobs', {
          kind: 'reroll',
          recordId: rerollBtn.dataset.rerollRecord,
        });
        emit('jobs:kick');
        toast('重 Roll Tag 任务已入队！', 'info');
      } catch (error) {
        toast(error.message, 'error');
      }
      return;
    }
    const saveVarBtn = e.target.closest('[data-save-variant]');
    if (saveVarBtn) {
      const vid = saveVarBtn.dataset.saveVariant;
      const rid = saveVarBtn.dataset.recId;
      const title = document.querySelector(`[data-var-title="${CSS.escape(vid)}"]`)?.value || '';
      const llmTags = document.querySelector(`[data-var-tags="${CSS.escape(vid)}"]`)?.value || '';
      try {
        await api('PATCH', `/api/records/${encodeURIComponent(rid)}/variants/${encodeURIComponent(vid)}`, {
          title,
          llmTags,
        });
        emit('gallery:reload');
        toast('Tag 版本已更新。', 'success');
      } catch (error) {
        toast(error.message, 'error');
      }
      return;
    }
    const renderVarBtn = e.target.closest('[data-render-variant]');
    if (renderVarBtn) {
      try {
        await api('POST', '/api/jobs', {
          kind: 'render',
          recordId: renderVarBtn.dataset.recId,
          variantId: renderVarBtn.dataset.renderVariant,
          albumId:
            activeAlbumFilter !== '__all__' && activeAlbumFilter !== '__uncat__'
              ? activeAlbumFilter
              : null,
        });
        emit('jobs:kick');
        toast('已按所选 Tag 版本排入生图队列！', 'success');
      } catch (error) {
        toast(error.message, 'error');
      }
    }
  });

  // Lightbox v3 bindings (zoom/pan reader + natural language panel)
  document.getElementById('btn-lb-close')?.addEventListener('click', () => {
    document.getElementById('lightbox-dialog')?.close();
  });
  document.getElementById('lb-prev')?.addEventListener('click', () => stepLightbox(-1));
  document.getElementById('lb-next')?.addEventListener('click', () => stepLightbox(1));

  document.getElementById('btn-lb-zoom-out')?.addEventListener('click', () => {
    zoomLightboxAt(lbView.scale / 1.25);
  });
  document.getElementById('btn-lb-zoom-in')?.addEventListener('click', () => {
    zoomLightboxAt(lbView.scale * 1.25);
  });
  document.getElementById('btn-lb-zoom-reset')?.addEventListener('click', () => {
    applyLightboxPreset('fit');
  });
  document.getElementById('btn-lb-zoom-fit')?.addEventListener('click', () => {
    applyLightboxPreset('fit');
  });
  document.getElementById('btn-lb-zoom-width')?.addEventListener('click', () => {
    applyLightboxPreset('width');
  });
  document.getElementById('btn-lb-zoom-actual')?.addEventListener('click', () => {
    applyLightboxPreset('actual');
  });
  document.getElementById('btn-lb-toggle-inspector')?.addEventListener('click', toggleLightboxInspector);

  const lbViewport = document.getElementById('lb-viewport');
  if (lbViewport) {
    lbViewport.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const factor = Math.exp(-e.deltaY * 0.0016);
        zoomLightboxAt(lbView.scale * factor, e.clientX, e.clientY);
      },
      { passive: false },
    );

    const activePointers = new Map();
    let panState = null;
    let pinchState = null;

    const readPinchMetrics = () => {
      const pts = [...activePointers.values()];
      if (pts.length < 2) return null;
      const [a, b] = pts;
      return {
        dist: Math.hypot(b.x - a.x, b.y - a.y),
        midX: (a.x + b.x) / 2,
        midY: (a.y + b.y) / 2,
      };
    };

    const beginPinch = () => {
      const metrics = readPinchMetrics();
      if (!metrics || metrics.dist < 8) return;
      pinchState = {
        startDist: metrics.dist,
        startScale: lbView.scale,
        lastMidX: metrics.midX,
        lastMidY: metrics.midY,
      };
      panState = null;
      lbViewport.classList.add('is-panning');
    };

    lbViewport.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (!lbView.natW) return;
      try {
        lbViewport.setPointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (activePointers.size === 1) {
        pinchState = null;
        panState = {
          pointerId: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          originPanX: lbView.panX,
          originPanY: lbView.panY,
          moved: false,
        };
      } else if (activePointers.size >= 2) {
        beginPinch();
      }
    });

    lbViewport.addEventListener('pointermove', (e) => {
      if (!activePointers.has(e.pointerId)) return;
      activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (activePointers.size >= 2) {
        if (!pinchState) beginPinch();
        const metrics = readPinchMetrics();
        if (!pinchState || !metrics) return;
        const ratio = metrics.dist / Math.max(pinchState.startDist, 1);
        zoomLightboxAt(pinchState.startScale * ratio, metrics.midX, metrics.midY);
        lbView.panX += metrics.midX - pinchState.lastMidX;
        lbView.panY += metrics.midY - pinchState.lastMidY;
        pinchState.lastMidX = metrics.midX;
        pinchState.lastMidY = metrics.midY;
        clampLightboxPan();
        updateLightboxTransform();
        return;
      }

      if (panState && panState.pointerId === e.pointerId) {
        const dx = e.clientX - panState.startX;
        const dy = e.clientY - panState.startY;
        if (!panState.moved && Math.hypot(dx, dy) < 3) return;
        panState.moved = true;
        lbViewport.classList.add('is-panning');
        lbView.panX = panState.originPanX + dx;
        lbView.panY = panState.originPanY + dy;
        clampLightboxPan();
        updateLightboxTransform();
      }
    });

    const endPointer = (e) => {
      activePointers.delete(e.pointerId);
      try {
        lbViewport.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      if (activePointers.size < 2) {
        pinchState = null;
      }
      if (activePointers.size === 1) {
        const [id, pt] = [...activePointers.entries()][0];
        panState = {
          pointerId: id,
          startX: pt.x,
          startY: pt.y,
          originPanX: lbView.panX,
          originPanY: lbView.panY,
          moved: true,
        };
      } else {
        panState = null;
        lbViewport.classList.remove('is-panning');
      }
    };
    lbViewport.addEventListener('pointerup', endPointer);
    lbViewport.addEventListener('pointercancel', endPointer);

    lbViewport.addEventListener('dblclick', (e) => {
      if (!lbView.natW || !lbView.natH) return;
      if (lbView.mode === 'fit') {
        const isWebtoon = lbView.natH / lbView.natW > 2.2;
        if (isWebtoon) {
          applyLightboxPreset('width', { x: e.clientX, y: e.clientY });
        } else {
          zoomLightboxAt(Math.max(lbView.fitScale * 2.1, 1), e.clientX, e.clientY);
        }
      } else {
        applyLightboxPreset('fit');
      }
    });

    if (typeof ResizeObserver !== 'undefined') {
      lbResizeObserver?.disconnect();
      lbResizeObserver = new ResizeObserver(() => {
        if (!document.getElementById('lightbox-dialog')?.open || !lbView.natW) return;
        if (lbView.mode === 'fit' || lbView.mode === 'width') {
          applyLightboxPreset(lbView.mode);
        } else {
          lbView.fitScale = computeLightboxFitScale();
          clampLightboxPan();
          updateLightboxTransform();
        }
      });
      lbResizeObserver.observe(lbViewport);
    }
  }

  document.getElementById('btn-lb-copy-natural')?.addEventListener('click', async () => {
    const text = lightboxNaturalMeta?.naturalText || '';
    if (!text) return;
    const ok = await copyTextToClipboard(text);
    toast(ok ? '已复制自然语言原词。' : '复制失败，请手动选中复制。', ok ? 'success' : 'warn');
  });

  document.getElementById('btn-lb-reuse-natural')?.addEventListener('click', () => {
    const text = lightboxNaturalMeta?.refillText || '';
    if (!text) return;
    document.getElementById('lightbox-dialog')?.close();
    emit('studio:reuse-natural', { text });
  });

  document.getElementById('lb-prompt-edit')?.addEventListener('input', renderLightboxWeightChips);
  document.getElementById('lb-weight-chips')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-chip-step]');
    if (!btn) return;
    const idx = Number(btn.dataset.chipIdx);
    const delta = Number(btn.dataset.chipStep);
    const promptEl = document.getElementById('lb-prompt-edit');
    promptEl.value = adjustPromptTagAtIndex(promptEl.value, idx, delta);
    renderLightboxWeightChips();
  });

  document.getElementById('btn-lb-add-char')?.addEventListener('click', () => {
    lightboxCharacters.push({ name: `角色 ${lightboxCharacters.length + 1}`, prompt: '', uc: '', center: { x: 0.5, y: 0.5 } });
    renderLightboxCharacters();
  });
  document.getElementById('lb-characters-editor')?.addEventListener('input', (e) => {
    const idx = Number(e.target.dataset.idx);
    const ch = lightboxCharacters[idx];
    if (!ch) return;
    if (e.target.dataset.lbChar) ch[e.target.dataset.lbChar] = e.target.value;
    if (e.target.dataset.lbCoord) {
      ch.center[e.target.dataset.lbCoord] = Math.min(1, Math.max(0, Number(e.target.value) || 0));
    }
  });
  document.getElementById('lb-characters-editor')?.addEventListener('click', (e) => {
    const del = e.target.closest('[data-lb-del-char]');
    if (!del) return;
    lightboxCharacters.splice(Number(del.dataset.lbDelChar), 1);
    renderLightboxCharacters();
  });

  document.getElementById('lb-use-source-i2i')?.addEventListener('change', (e) => {
    document.getElementById('lb-i2i-controls').hidden = !e.target.checked;
  });
  document.getElementById('lb-i2i-strength')?.addEventListener('input', (e) => {
    document.getElementById('lb-i2i-strength-val').textContent = Number(e.target.value).toFixed(2);
  });

  document.getElementById('lb-album-select')?.addEventListener('change', async (e) => {
    if (!lightboxItemId) return;
    try {
      await api('POST', `/api/history/${encodeURIComponent(lightboxItemId)}/album`, {
        albumId: e.target.value || null,
      });
      emit('gallery:reload');
      toast('已调整作品所属画册。', 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  document.getElementById('btn-lb-send-i2i')?.addEventListener('click', () => {
    const item = state.history.find((h) => h.id === lightboxItemId);
    if (!item) return;
    document.getElementById('lightbox-dialog')?.close();
    emit('studio:send-i2i-item', item);
    toast('已送入工坊图生图槽！', 'success');
  });

  document.getElementById('btn-lb-reuse-studio')?.addEventListener('click', () => {
    const item = state.history.find((h) => h.id === lightboxItemId);
    if (!item) return;
    document.getElementById('lightbox-dialog')?.close();
    emit('studio:reuse-item', item);
    toast('已将全套参数与角色坐标带入灵感工坊。', 'success');
  });

  document.getElementById('btn-lb-save-ref')?.addEventListener('click', async () => {
    if (!lightboxItemId) return;
    try {
      const res = await api('POST', '/api/references', {
        fromHistoryId: lightboxItemId,
        mode: 'character&style',
      });
      state.references = res.items || [];
      emit('state:assets');
      toast('已存入精确参考资产柜！', 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  document.getElementById('btn-lb-set-cover')?.addEventListener('click', async () => {
    const item = state.history.find((h) => h.id === lightboxItemId);
    if (!item?.albumId) return;
    try {
      const res = await api('POST', `/api/albums/${encodeURIComponent(item.albumId)}/cover`, {
        historyId: item.id,
      });
      state.albums = res.albums || [];
      renderGallery();
      toast('已设为画册封面！', 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  document.getElementById('btn-lb-trash')?.addEventListener('click', async () => {
    if (!lightboxItemId) return;
    const prevId = lightboxItemId;
    try {
      await api('DELETE', `/api/history/${encodeURIComponent(prevId)}`);
      document.getElementById('lightbox-dialog')?.close();
      lightboxItemId = '';
      emit('gallery:reload');
      toast('作品已移入回收站（可随时恢复）。');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  document.getElementById('btn-lb-rerender')?.addEventListener('click', async () => {
    if (!lightboxItemId) return;
    const useSourceAsImg2Img = Boolean(document.getElementById('lb-use-source-i2i')?.checked);
    const img2imgStrength = Number(document.getElementById('lb-i2i-strength')?.value) || 0.55;
    try {
      await api('POST', '/api/jobs', {
        kind: 'rerender',
        historyId: lightboxItemId,
        prompt: document.getElementById('lb-prompt-edit').value.trim(),
        negativePrompt: document.getElementById('lb-neg-edit').value.trim(),
        characters: lightboxCharacters.filter((c) => c.prompt.trim()),
        model: document.getElementById('lb-rerender-model').value,
        seedMode: document.getElementById('lb-seed-mode').value,
        albumId: document.getElementById('lb-album-select').value || null,
        useSourceAsImg2Img,
        img2imgStrength,
      });
      document.getElementById('lightbox-dialog')?.close();
      emit('jobs:kick');
      emit('nav:switch', 'studio');
      toast(
        useSourceAsImg2Img ? '原图直连 Img2Img 精修任务已入队！' : '微调重画任务已入队！',
        'success',
      );
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  // Prompt Favorites Modal (shared by Studio and NAI Presets page)
  document.getElementById('btn-open-prompt-favs')?.addEventListener('click', () => {
    favsTargetMode = 'studio';
    renderFavsModal();
    document.getElementById('prompt-favs-modal')?.showModal();
  });
  document.getElementById('btn-nai-open-prompt-favs')?.addEventListener('click', () => {
    favsTargetMode = 'nai';
    renderFavsModal();
    document.getElementById('prompt-favs-modal')?.showModal();
  });
  document.getElementById('btn-save-fav')?.addEventListener('click', async () => {
    const name = document.getElementById('fav-edit-name').value.trim();
    const positive = document.getElementById('fav-edit-pos').value.trim();
    const negative = document.getElementById('fav-edit-neg').value.trim();
    try {
      const res = await api('POST', '/api/prompts', { name, positive, negative });
      state.promptFavs = res.prompts || [];
      document.getElementById('fav-edit-name').value = '';
      document.getElementById('fav-edit-pos').value = '';
      document.getElementById('fav-edit-neg').value = '';
      renderFavsModal();
      toast('已保存至提示词收藏夹。', 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  });
  document.getElementById('favs-list-container')?.addEventListener('click', async (e) => {
    const applyBtn = e.target.closest('[data-apply-fav]');
    if (applyBtn) {
      const p = state.promptFavs.find((f) => f.id === applyBtn.dataset.applyFav);
      if (p) {
        const posId = favsTargetMode === 'nai' ? 'set-nai-base-positive' : 'studio-base-positive';
        const negId = favsTargetMode === 'nai' ? 'set-nai-negative-prompt' : 'studio-negative-prompt';
        const label = favsTargetMode === 'nai' ? 'NAI 预设底词' : '工坊固定底词';
        if (p.positive) document.getElementById(posId).value = p.positive;
        if (p.negative) document.getElementById(negId).value = p.negative;
        document.getElementById('prompt-favs-modal')?.close();
        toast(`已将「${p.name}」填入${label}。`, 'success');
      }
      return;
    }
    const delBtn = e.target.closest('[data-del-fav]');
    if (delBtn) {
      const res = await api('DELETE', `/api/prompts/${encodeURIComponent(delBtn.dataset.delFav)}`).catch(
        (err) => toast(err.message, 'error'),
      );
      if (res) {
        state.promptFavs = res.prompts || [];
        renderFavsModal();
      }
    }
  });

  // Trash Modal
  document.getElementById('btn-open-trash')?.addEventListener('click', () => {
    renderTrashModal();
    document.getElementById('trash-modal')?.showModal();
  });
  document.getElementById('trash-grid-container')?.addEventListener('click', async (e) => {
    const restBtn = e.target.closest('[data-restore-trash]');
    if (restBtn) {
      try {
        const res = await api('POST', `/api/trash/${encodeURIComponent(restBtn.dataset.restoreTrash)}/restore`);
        state.trash = res.items || [];
        renderTrashModal();
        emit('gallery:reload');
        toast('作品已恢复至画廊！', 'success');
      } catch (error) {
        toast(error.message, 'error');
      }
      return;
    }
    const purgeBtn = e.target.closest('[data-purge-trash]');
    if (purgeBtn) {
      const ok = await askConfirm('彻底删除', '彻底删除后无法恢复，确定删除吗？');
      if (!ok) return;
      try {
        const res = await api('DELETE', `/api/trash/${encodeURIComponent(purgeBtn.dataset.purgeTrash)}`);
        state.trash = res.items || [];
        renderTrashModal();
        renderGallery();
      } catch (error) {
        toast(error.message, 'error');
      }
    }
  });
  document.getElementById('btn-empty-trash')?.addEventListener('click', async () => {
    if (!state.trash.length) return;
    const ok = await askConfirm('清空回收站', `确定永久删除回收站中的全部 ${state.trash.length} 张作品吗？`);
    if (!ok) return;
    try {
      await api('DELETE', '/api/trash');
      state.trash = [];
      renderTrashModal();
      renderGallery();
      toast('回收站已清空。');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  // Sync Modal
  document.getElementById('btn-open-sync')?.addEventListener('click', openSyncModal);
  document.getElementById('btn-save-sync-config')?.addEventListener('click', async () => {
    try {
      const res = await api('POST', '/api/sync/settings', {
        enabled: document.getElementById('sync-enabled').checked,
        deviceName: document.getElementById('sync-device-name').value.trim(),
        port: Number(document.getElementById('sync-listen-port').value) || 3801,
        token: document.getElementById('sync-auth-token').value.trim(),
      });
      if (state.config) state.config.sync = res.config;
      toast('局域网同步设置已保存。', 'success');
      await openSyncModal();
    } catch (error) {
      toast(error.message, 'error');
    }
  });
  document.getElementById('btn-run-sync-now')?.addEventListener('click', async () => {
    const host = document.getElementById('sync-peer-host').value.trim();
    const port = Number(document.getElementById('sync-peer-port').value) || 3801;
    const peerToken = document.getElementById('sync-peer-token').value.trim();
    if (!host) return toast('请填写对端局域网 IP 地址。', 'warn');

    const peerUrl = /^https?:\/\//i.test(host) ? host : `http://${host}:${port}`;
    try {
      if (peerToken) {
        await api('POST', '/api/sync/settings', { token: peerToken });
      }
      toast('正在与对端双向合并作品库…', 'info');
      const { result } = await api('POST', '/api/sync/run', { peerUrl });
      emit('gallery:reload');
      toast(
        `同步成功！下载 ${result.downloaded || 0} 张，上传 ${result.uploaded || 0} 张。`,
        'success',
        5000,
      );
    } catch (error) {
      toast(error.message, 'error', 5200);
    }
  });

  // Settings View bindings
  document.querySelectorAll('[data-toggle-secret]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const input = document.getElementById(btn.dataset.toggleSecret);
      if (input) input.type = input.type === 'password' ? 'text' : 'password';
    });
  });

  // LLM Custom Model Picker (decoupled from #set-llm-model input text)
  document.getElementById('set-llm-model')?.addEventListener('input', () => {
    if (!document.getElementById('llm-model-picker')?.hidden) {
      renderLlmModelPicker();
    }
  });

  document.getElementById('btn-toggle-llm-models')?.addEventListener('click', () => {
    const picker = document.getElementById('llm-model-picker');
    if (!picker) return;
    picker.hidden = !picker.hidden;
    renderLlmModelPicker();
    if (!picker.hidden) {
      document.getElementById('llm-model-filter')?.focus();
    }
  });

  document.getElementById('btn-close-llm-models')?.addEventListener('click', () => {
    const picker = document.getElementById('llm-model-picker');
    if (picker) picker.hidden = true;
    renderLlmModelPicker();
  });

  document.getElementById('llm-model-filter')?.addEventListener('input', renderLlmModelPicker);

  document.getElementById('llm-model-list')?.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-pick-llm-model]');
    if (!chip) return;
    const modelInput = document.getElementById('set-llm-model');
    if (modelInput) modelInput.value = chip.dataset.pickLlmModel;
    renderLlmModelPicker();
    toast(`已选择模型：${chip.dataset.pickLlmModel}（记得点击「覆盖保存」或「保存当前 LLM 接口配置」）`, 'info', 2800);
  });

  document.getElementById('btn-fetch-llm-models')?.addEventListener('click', async () => {
    const baseUrl = document.getElementById('set-llm-baseurl').value.trim();
    const apiKey = document.getElementById('set-llm-apikey').value.trim();
    const fetchBtn = document.getElementById('btn-fetch-llm-models');
    if (fetchBtn) fetchBtn.disabled = true;
    try {
      const res = await api('POST', '/api/llm/models', { baseUrl, apiKey });
      const models = Array.isArray(res.models) ? res.models : [];
      currentLlmModels = models;

      // 仅更新可用模型缓存，不覆盖当前未保存的表单字段
      const saved = await api('POST', '/api/config', {
        llm: { availableModels: models, availableModelsBaseUrl: baseUrl },
      });
      state.config = saved.config;

      const filterEl = document.getElementById('llm-model-filter');
      if (filterEl) filterEl.value = '';
      const picker = document.getElementById('llm-model-picker');
      if (picker) picker.hidden = false;
      renderLlmModelPicker();

      toast(`成功拉取 ${models.length} 个可用模型！已在下方完整展开供选择。`, 'success');
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      if (fetchBtn) fetchBtn.disabled = false;
    }
  });

  document.getElementById('btn-save-llm-settings')?.addEventListener('click', async () => {
    try {
      const res = await api('POST', '/api/config', {
        llm: collectLlmFormPayload(),
      });
      state.config = res.config;
      emit('state:config');
      toast('当前 LLM 接口配置已安全保存！', 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  // LLM Connection Presets (bound by stable preset.id)
  document.getElementById('set-llm-preset-select')?.addEventListener('change', (e) => {
    selectedLlmPresetId = e.target.value || '';
    writeStoredPresetId(ACTIVE_LLM_PRESET_KEY, selectedLlmPresetId);
    updatePresetBadge('llm-preset-status-badge', state.config?.llm?.presets || [], selectedLlmPresetId);
  });

  const saveNewLlmPreset = async () => {
    const existing = (state.config?.llm?.presets || []).find((p) => p.id === selectedLlmPresetId);
    const defaultName = existing
      ? `${existing.name} 副本`
      : document.getElementById('set-llm-model')?.value?.trim() || '';
    const name = await askPrompt('另存为 LLM 预设', '请输入新预设名称（如 DeepSeek / Gemini Relay）：', defaultName);
    if (!name) return;
    const payload = collectLlmFormPayload();
    const newId = makeClientPresetId('llm');
    const presets = [
      ...(state.config?.llm?.presets || []),
      { id: newId, name, ...payload },
    ];
    try {
      const res = await api('POST', '/api/config', { llm: { ...payload, presets } });
      selectedLlmPresetId = newId;
      writeStoredPresetId(ACTIVE_LLM_PRESET_KEY, newId);
      state.config = res.config;
      emit('state:config');
      toast(`已新建并启用 LLM 预设「${name}」！`, 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  };

  document.getElementById('btn-save-llm-preset')?.addEventListener('click', saveNewLlmPreset);

  document.getElementById('btn-update-llm-preset')?.addEventListener('click', async () => {
    const id = document.getElementById('set-llm-preset-select')?.value || selectedLlmPresetId;
    const presets = [...(state.config?.llm?.presets || [])];
    const idx = presets.findIndex((p) => p.id === id);
    if (idx < 0) {
      await saveNewLlmPreset();
      return;
    }
    const target = presets[idx];
    const payload = collectLlmFormPayload();
    presets[idx] = { ...target, ...payload, id: target.id, name: target.name };
    try {
      const res = await api('POST', '/api/config', { llm: { ...payload, presets } });
      selectedLlmPresetId = target.id;
      writeStoredPresetId(ACTIVE_LLM_PRESET_KEY, target.id);
      state.config = res.config;
      emit('state:config');
      toast(`已将改动覆盖保存到 LLM 预设「${target.name}」并同步生效！`, 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  document.getElementById('btn-apply-llm-preset')?.addEventListener('click', async () => {
    const id = document.getElementById('set-llm-preset-select')?.value || '';
    const p = (state.config?.llm?.presets || []).find((item) => item.id === id);
    if (!p) return toast('请先选择一个已保存的 LLM 预设。', 'warn');
    try {
      const { id: _ignoreId, name: _ignoreName, ...applyFields } = p;
      const res = await api('POST', '/api/config', { llm: applyFields });
      selectedLlmPresetId = p.id;
      writeStoredPresetId(ACTIVE_LLM_PRESET_KEY, p.id);
      state.config = res.config;
      emit('state:config');
      toast(`已加载并应用 LLM 预设「${p.name}」。`, 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  document.getElementById('btn-rename-llm-preset')?.addEventListener('click', async () => {
    const id = document.getElementById('set-llm-preset-select')?.value || '';
    const presets = [...(state.config?.llm?.presets || [])];
    const idx = presets.findIndex((p) => p.id === id);
    if (idx < 0) return toast('请先选择一个要重命名的 LLM 预设。', 'warn');
    const name = await askPrompt('重命名 LLM 预设', '请输入新名称：', presets[idx].name);
    if (!name) return;
    presets[idx] = { ...presets[idx], name };
    try {
      const res = await api('POST', '/api/config', { llm: { presets } });
      selectedLlmPresetId = presets[idx].id;
      writeStoredPresetId(ACTIVE_LLM_PRESET_KEY, selectedLlmPresetId);
      state.config = res.config;
      emit('state:config');
      toast(`LLM 预设已重命名为「${name}」。`, 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  document.getElementById('btn-del-llm-preset')?.addEventListener('click', async () => {
    const id = document.getElementById('set-llm-preset-select')?.value || '';
    const presets = [...(state.config?.llm?.presets || [])];
    const idx = presets.findIndex((p) => p.id === id);
    if (idx < 0) return toast('请先选择一个要删除的 LLM 预设。', 'warn');
    const ok = await askConfirm('删除 LLM 预设', `确定删除预设「${presets[idx].name}」吗？`);
    if (!ok) return;
    presets.splice(idx, 1);
    try {
      const res = await api('POST', '/api/config', { llm: { presets } });
      selectedLlmPresetId = '';
      writeStoredPresetId(ACTIVE_LLM_PRESET_KEY, '');
      state.config = res.config;
      emit('state:config');
      toast('已删除 LLM 预设。');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  // NAI Presets Workbench (artist prompt / quality tags / negative / sampler)
  document.getElementById('set-nai-model')?.addEventListener('change', applySettingsNaiModelCapabilityUI);
  document.getElementById('set-nai-size-preset')?.addEventListener('change', (e) => {
    if (e.target.value === 'custom') return;
    const [w, h] = e.target.value.split('x').map(Number);
    if (w && h) {
      document.getElementById('set-nai-width').value = String(w);
      document.getElementById('set-nai-height').value = String(h);
    }
  });
  for (const id of ['set-nai-width', 'set-nai-height']) {
    document.getElementById(id)?.addEventListener('change', syncSettingsNaiSizePresetDropdown);
  }
  document.getElementById('btn-set-nai-swap-size')?.addEventListener('click', () => {
    const wEl = document.getElementById('set-nai-width');
    const hEl = document.getElementById('set-nai-height');
    if (!wEl || !hEl) return;
    const tmp = wEl.value;
    wEl.value = hEl.value;
    hEl.value = tmp;
    syncSettingsNaiSizePresetDropdown();
  });

  document.getElementById('btn-pull-studio-nai')?.addEventListener('click', () => {
    const draft = {
      model: document.getElementById('studio-nai-model')?.value,
      width: Number(document.getElementById('studio-width')?.value) || 832,
      height: Number(document.getElementById('studio-height')?.value) || 1216,
      steps: Number(document.getElementById('studio-steps')?.value) || 28,
      scale: Number(document.getElementById('studio-scale')?.value) || 5,
      sampler: document.getElementById('studio-sampler')?.value,
      noiseSchedule: document.getElementById('studio-noise-schedule')?.value,
      cfgRescale: Number(document.getElementById('studio-cfg-rescale')?.value) || 0,
      seed: Number(document.getElementById('studio-seed')?.value ?? -1),
      qualityPresetId: document.getElementById('studio-quality-preset')?.value,
      ucPresetId: document.getElementById('studio-uc-preset')?.value,
      varietyBoost: Boolean(document.getElementById('studio-variety-boost')?.checked),
      transparentBackground: Boolean(document.getElementById('studio-transparent-bg')?.checked),
      qualityToggle: Boolean(document.getElementById('studio-legacy-quality')?.checked),
      artistPrompt: document.getElementById('studio-artist-prompt')?.value || '',
      basePositive: document.getElementById('studio-base-positive')?.value || '',
      negativePrompt: document.getElementById('studio-negative-prompt')?.value || '',
    };
    fillNaiPresetFormFields(draft);
    toast('已将灵感工坊当前参数草稿同步至本界面。', 'info');
  });

  document.getElementById('btn-save-nai-defaults')?.addEventListener('click', async () => {
    try {
      const fields = collectNaiPresetFieldsFromForm();
      const res = await api('POST', '/api/config', { novelai: fields });
      state.config = res.config;
      emit('state:config');
      toast('已保存为当前生效默认参数并同步至灵感工坊！', 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  document.getElementById('btn-save-nai-api')?.addEventListener('click', async () => {
    try {
      const res = await api('POST', '/api/config', {
        novelai: {
          baseUrl: document.getElementById('set-nai-baseurl').value.trim(),
          apiKey: document.getElementById('set-nai-apikey').value.trim(),
          timeoutSeconds: Number(document.getElementById('set-nai-timeout').value),
        },
      });
      state.config = res.config;
      emit('state:config');
      toast('NovelAI 接口连接配置已安全保存！', 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  document.getElementById('set-nai-preset-select')?.addEventListener('change', (e) => {
    selectedNaiPresetId = e.target.value || '';
    writeStoredPresetId(ACTIVE_NAI_PRESET_KEY, selectedNaiPresetId);
    updatePresetBadge('nai-preset-status-badge', state.config?.novelai?.presets || [], selectedNaiPresetId);
  });

  const applyNaiPresetById = async (id) => {
    const p = (state.config?.novelai?.presets || []).find((item) => item.id === id);
    if (!p) return toast('请先选择一个已保存的 NovelAI 预设。', 'warn');
    try {
      const { id: _ignoreId, name: _ignoreName, ...applyFields } = p;
      const res = await api('POST', '/api/config', { novelai: applyFields });
      selectedNaiPresetId = p.id;
      writeStoredPresetId(ACTIVE_NAI_PRESET_KEY, p.id);
      state.config = res.config;
      emit('state:config');
      toast(`已加载并应用 NovelAI 预设「${p.name}」（画师串与质量词已同步至工坊）。`, 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  };

  const saveNewNaiPreset = async () => {
    const existing = (state.config?.novelai?.presets || []).find((p) => p.id === selectedNaiPresetId);
    const defaultName = existing ? `${existing.name} 副本` : '';
    const name = await askPrompt('另存为 NovelAI 预设', '请输入预设名称（保存当前画师串、质量词、负面词与采样参数）：', defaultName);
    if (!name) return;
    const fields = collectNaiPresetFieldsFromForm();
    const newId = makeClientPresetId('nai');
    const presets = [
      ...(state.config?.novelai?.presets || []),
      { id: newId, name, ...fields },
    ];
    try {
      const res = await api('POST', '/api/config', { novelai: { ...fields, presets } });
      selectedNaiPresetId = newId;
      writeStoredPresetId(ACTIVE_NAI_PRESET_KEY, newId);
      state.config = res.config;
      emit('state:config');
      toast(`已新建并启用 NovelAI 预设「${name}」！`, 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  };

  document.getElementById('btn-save-nai-preset')?.addEventListener('click', saveNewNaiPreset);

  document.getElementById('btn-update-nai-preset')?.addEventListener('click', async () => {
    const id = document.getElementById('set-nai-preset-select')?.value || selectedNaiPresetId;
    const presets = [...(state.config?.novelai?.presets || [])];
    const idx = presets.findIndex((p) => p.id === id);
    if (idx < 0) {
      await saveNewNaiPreset();
      return;
    }
    const target = presets[idx];
    const fields = collectNaiPresetFieldsFromForm();
    presets[idx] = { ...target, ...fields, id: target.id, name: target.name };
    try {
      const res = await api('POST', '/api/config', { novelai: { ...fields, presets } });
      selectedNaiPresetId = target.id;
      writeStoredPresetId(ACTIVE_NAI_PRESET_KEY, target.id);
      state.config = res.config;
      emit('state:config');
      toast(`已将画师串、质量词与参数覆盖保存到「${target.name}」并同步生效！`, 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  document.getElementById('btn-apply-nai-preset')?.addEventListener('click', () => {
    const id = document.getElementById('set-nai-preset-select')?.value || '';
    void applyNaiPresetById(id);
  });

  document.getElementById('btn-rename-nai-preset')?.addEventListener('click', async () => {
    const id = document.getElementById('set-nai-preset-select')?.value || '';
    const presets = [...(state.config?.novelai?.presets || [])];
    const idx = presets.findIndex((p) => p.id === id);
    if (idx < 0) return toast('请先选择一个要重命名的 NovelAI 预设。', 'warn');
    const name = await askPrompt('重命名 NovelAI 预设', '请输入新名称：', presets[idx].name);
    if (!name) return;
    presets[idx] = { ...presets[idx], name };
    try {
      const res = await api('POST', '/api/config', { novelai: { presets } });
      selectedNaiPresetId = presets[idx].id;
      writeStoredPresetId(ACTIVE_NAI_PRESET_KEY, selectedNaiPresetId);
      state.config = res.config;
      emit('state:config');
      toast(`NovelAI 预设已重命名为「${name}」。`, 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  document.getElementById('btn-del-nai-preset')?.addEventListener('click', async () => {
    const id = document.getElementById('set-nai-preset-select')?.value || '';
    const presets = [...(state.config?.novelai?.presets || [])];
    const idx = presets.findIndex((p) => p.id === id);
    if (idx < 0) return toast('请先选择一个要删除的 NovelAI 预设。', 'warn');
    const ok = await askConfirm('删除 NovelAI 预设', `确定删除预设「${presets[idx].name}」吗？`);
    if (!ok) return;
    presets.splice(idx, 1);
    try {
      const res = await api('POST', '/api/config', { novelai: { presets } });
      selectedNaiPresetId = '';
      writeStoredPresetId(ACTIVE_NAI_PRESET_KEY, '');
      state.config = res.config;
      emit('state:config');
      toast('已删除 NovelAI 预设。');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  on('nai:apply-preset-id', (id) => void applyNaiPresetById(id));
  on('nai:open-with-studio-draft', (draft) => {
    fillNaiPresetFormFields(draft);
  });

  // Diagnostics
  document.getElementById('btn-refresh-diag')?.addEventListener('click', refreshDiagnosticsPanel);
  document.getElementById('btn-clear-diag')?.addEventListener('click', async () => {
    await api('DELETE', '/api/nai/diagnostics');
    await refreshDiagnosticsPanel();
    toast('诊断日志已清空。');
  });

  // Prompt Presets & Multi-block Editor
  document.getElementById('set-prompt-preset-select')?.addEventListener('change', (e) => {
    updateSettingsPromptPresetDesc(e.target.value);
  });

  document.getElementById('settings-skill-chips')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-settings-toggle-skill]');
    if (!btn) return;
    const id = btn.dataset.settingsToggleSkill;
    const current = Array.isArray(state.config?.llm?.activeSkills)
      ? state.config.llm.activeSkills
      : state.promptPresets.activeSkills || [];
    const next = new Set(current);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    const activeSkills = Array.from(next);
    try {
      const res = await api('POST', '/api/config', { llm: { activeSkills } });
      state.config = res.config;
      state.promptPresets.activeSkills = res.config?.llm?.activeSkills || activeSkills;
      emit('state:config');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  document.getElementById('btn-apply-prompt-preset')?.addEventListener('click', async () => {
    const id = document.getElementById('set-prompt-preset-select').value;
    if (!id) return;
    try {
      const res = await api('POST', '/api/prompt-presets/apply', { id });
      state.config = res.config;
      state.promptPresets = {
        ...state.promptPresets,
        presets: res.presets,
        activeId: res.activeId,
        structuredOutput: res.structuredOutput,
        skills: res.skills || state.promptPresets.skills,
        activeSkills: res.activeSkills || state.config?.llm?.activeSkills || [],
      };
      emit('state:config');
      toast('已应用提示词预设！', 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  const savePromptPresetFlow = async (asNew) => {
    const currentId = document.getElementById('set-prompt-preset-select').value;
    const current = state.promptPresets.presets.find((p) => p.id === currentId);
    const defaultName = !asNew && current && !current.builtin ? current.name : '';
    const name = await askPrompt('保存提示词预设', '请输入预设名称：', defaultName);
    if (!name) return;
    try {
      const res = await api('POST', '/api/prompt-presets/save', {
        preset: {
          id: !asNew && current && !current.builtin ? current.id : '',
          name,
          structuredOutput: document.getElementById('set-structured-output').checked,
          blocks: editingBlocks,
        },
      });
      state.promptPresets.presets = res.presets;
      const cfgRes = await api('GET', '/api/config');
      state.config = cfgRes.config;
      emit('state:config');
      toast(`提示词预设「${res.preset.name}」已保存！`, 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  };

  document.getElementById('btn-save-prompt-preset')?.addEventListener('click', () => savePromptPresetFlow(false));
  document.getElementById('btn-saveas-prompt-preset')?.addEventListener('click', () => savePromptPresetFlow(true));

  document.getElementById('btn-del-prompt-preset')?.addEventListener('click', async () => {
    const id = document.getElementById('set-prompt-preset-select').value;
    if (!id) return;
    try {
      const res = await api('POST', '/api/prompt-presets/delete', { id });
      state.promptPresets.presets = res.presets;
      state.promptPresets.activeId = res.activeId;
      emit('state:config');
      toast('已删除自定义预设。');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  document.getElementById('btn-export-prompt-presets')?.addEventListener('click', async () => {
    await downloadFromApi('/api/prompt-presets/export', 'nai-atelier-prompt-presets.json').catch((err) =>
      toast(err.message, 'error'),
    );
  });

  const ppImportFile = document.getElementById('prompt-preset-import-file');
  document.getElementById('btn-import-prompt-presets')?.addEventListener('click', () => ppImportFile?.click());
  ppImportFile?.addEventListener('change', async () => {
    const file = ppImportFile.files?.[0];
    ppImportFile.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      const res = await api('POST', '/api/prompt-presets/import', { text });
      state.promptPresets.presets = res.presets;
      emit('state:config');
      toast(`成功导入 ${res.added} 个预设！`, 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  document.getElementById('btn-add-prompt-block')?.addEventListener('click', () => {
    editingBlocks.push({
      id: `blk-${Date.now()}`,
      role: 'system',
      position: 'before',
      enabled: true,
      content: '',
    });
    renderPromptBlocksEditor();
  });

  document.getElementById('prompt-blocks-list')?.addEventListener('input', (e) => {
    const idx = Number(e.target.dataset.idx);
    const blk = editingBlocks[idx];
    if (!blk) return;
    const field = e.target.dataset.blkField;
    if (field === 'enabled') blk.enabled = e.target.checked;
    else if (field) blk[field] = e.target.value;
  });

  document.getElementById('prompt-blocks-list')?.addEventListener('click', (e) => {
    const moveBtn = e.target.closest('[data-blk-move]');
    if (moveBtn) {
      const idx = Number(moveBtn.dataset.idx);
      const dir = Number(moveBtn.dataset.blkMove);
      const target = idx + dir;
      if (target >= 0 && target < editingBlocks.length) {
        const tmp = editingBlocks[idx];
        editingBlocks[idx] = editingBlocks[target];
        editingBlocks[target] = tmp;
        renderPromptBlocksEditor();
      }
      return;
    }
    const delBtn = e.target.closest('[data-blk-del]');
    if (delBtn) {
      editingBlocks.splice(Number(delBtn.dataset.blkDel), 1);
      renderPromptBlocksEditor();
    }
  });

  document.getElementById('btn-save-prompt-blocks')?.addEventListener('click', async () => {
    try {
      const res = await api('POST', '/api/config', {
        llm: {
          structuredOutput: document.getElementById('set-structured-output').checked,
          promptBlocks: editingBlocks,
        },
      });
      state.config = res.config;
      state.promptPresets.activeId = res.config?.llm?.activePromptPresetId || '';
      emit('state:config');
      toast('提示词消息块结构已保存！', 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  // Keyboard navigation & zoom shortcuts in Lightbox
  window.addEventListener('keydown', (e) => {
    const lb = document.getElementById('lightbox-dialog');
    if (!lb?.open) return;
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      stepLightbox(-1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      stepLightbox(1);
    } else if (e.key === '+' || e.key === '=') {
      e.preventDefault();
      zoomLightboxAt(lbView.scale * 1.25);
    } else if (e.key === '-' || e.key === '_') {
      e.preventDefault();
      zoomLightboxAt(lbView.scale / 1.25);
    } else if (e.key === '0') {
      e.preventDefault();
      applyLightboxPreset('fit');
    } else if (e.key === '1') {
      e.preventDefault();
      applyLightboxPreset('actual');
    } else if (e.key === 'w' || e.key === 'W') {
      e.preventDefault();
      applyLightboxPreset('width');
    } else if (e.key === 'f' || e.key === 'F') {
      e.preventDefault();
      toggleLightboxInspector();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const { vh } = getLightboxViewportSize();
      if (lbView.natH * lbView.scale > vh - 40) {
        e.preventDefault();
        lbView.panY += e.key === 'ArrowUp' ? 140 : -140;
        clampLightboxPan();
        updateLightboxTransform();
      }
    }
  });

  on('lightbox:open', openLightbox);
  on('state:history', renderGallery);
  on('state:config', syncSettingsFromConfig);
}
