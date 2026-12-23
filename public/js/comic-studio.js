/* ==========================================================================
   NAI Atelier v3.0 — AI Storyboard & Multi-Format Manga Script Workbench
   ========================================================================== */

import {
  state,
  api,
  on,
  emit,
  toast,
  askConfirm,
  escapeHtml,
} from './api.js?v=3.0.1-1';

const FORMAT_LABELS = {
  webtoon: '手机竖屏彩漫',
  '4koma': '四格小剧场',
  manga: '黑白日漫页',
  storyboard: '自由插画分镜',
};

const FORMAT_DEFAULT_STYLE = {
  webtoon: 'full color, webtoon, clean shading, dramatic lighting',
  '4koma': 'clean lineart, anime cel shading, expressive face',
  manga: 'monochrome, greyscale, manga, clean lineart, screentones, high contrast',
  storyboard: '',
};

let draftFormat = 'webtoon';
let draftCastIds = new Set();

export function getActiveComic() {
  return (
    state.comics.find((c) => c.id === state.activeComicId) ||
    state.comics[0] ||
    null
  );
}

/* Render Project Sidebar & Active Comic Script ---------------------------- */

export function renderComicStudio() {
  const navCount = document.getElementById('nav-count-comics');
  if (navCount) navCount.textContent = String(state.comics.length);

  const listEl = document.getElementById('comic-project-list');
  const active = getActiveComic();
  if (active) state.activeComicId = active.id;

  if (listEl) {
    if (state.comics.length === 0) {
      listEl.innerHTML = `<p class="help-text">暂无漫画工程。输入剧情梗概点击「✨ AI 拆解分镜」即可一键创建。</p>`;
    } else {
      listEl.innerHTML = state.comics
        .map(
          (c) => `
          <button type="button" class="comic-project-item ${c.id === state.activeComicId ? 'is-active' : ''}" data-select-comic="${escapeHtml(c.id)}">
            <strong style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(c.title)}</strong>
            <span class="help-text">${escapeHtml(FORMAT_LABELS[c.format] || c.format)} · ${(c.panels || []).length} 格</span>
          </button>
        `,
        )
        .join('');
    }
  }

  renderCastSelectorAndStyleRefs(active);
  populateComicForm(active);
  renderComicPanelCards(active);
  emit('comic:active-changed', active);
}

function renderCastSelectorAndStyleRefs(active) {
  const castBox = document.getElementById('comic-cast-chips');
  const styleRefSel = document.getElementById('comic-style-ref-select');

  if (active) {
    draftCastIds = new Set(active.castCharacterIds || []);
    draftFormat = active.format || 'webtoon';
  }

  if (castBox) {
    if (state.characters.length === 0) {
      castBox.innerHTML = `<span class="help-text">角色库暂无角色（仍可直接输入剧情拆格，或先到「角色与参考库」建档锁定人设）。</span>`;
    } else {
      castBox.innerHTML = state.characters
        .map(
          (ch) => `
          <button type="button" class="cast-chip ${draftCastIds.has(ch.id) ? 'is-selected' : ''}" data-toggle-cast="${escapeHtml(ch.id)}">
            ${draftCastIds.has(ch.id) ? '✓ ' : '+ '}${escapeHtml(ch.name)}
          </button>
        `,
        )
        .join('');
    }
  }

  if (styleRefSel) {
    const current = active?.styleReferenceAssetId || '';
    styleRefSel.innerHTML =
      `<option value="">（不挂载全局画风参考图）</option>` +
      state.references
        .map(
          (r) =>
            `<option value="${escapeHtml(r.id)}" ${r.id === current ? 'selected' : ''}>${escapeHtml(r.name)} [${escapeHtml(r.mode)}]</option>`,
        )
        .join('');
  }
}

function populateComicForm(active) {
  const titleEl = document.getElementById('comic-active-title');
  const badgeEl = document.getElementById('comic-format-badge');
  const anchorEl = document.getElementById('comic-scene-anchor');
  const styleEl = document.getElementById('comic-style-tags');
  const countEl = document.getElementById('comic-panel-count');
  const synEl = document.getElementById('comic-synopsis-input');

  const fmt = active?.format || draftFormat || 'webtoon';
  document.querySelectorAll('#comic-format-cards .format-card').forEach((card) => {
    card.classList.toggle('is-active', card.dataset.format === fmt);
  });

  if (badgeEl) badgeEl.textContent = FORMAT_LABELS[fmt] || fmt;
  if (titleEl) titleEl.value = active?.title || '';
  if (anchorEl) anchorEl.value = active?.sceneAnchor || '';
  if (styleEl) styleEl.value = active ? active.styleTags || '' : FORMAT_DEFAULT_STYLE[fmt] || '';
  if (synEl) synEl.value = active?.synopsis || '';
  if (countEl) {
    if (fmt === '4koma') {
      countEl.value = '4';
      countEl.disabled = true;
    } else {
      countEl.disabled = false;
      countEl.value = String(active?.panels?.length || 4);
    }
  }
}

function renderComicPanelCards(active) {
  const box = document.getElementById('comic-panels-container');
  if (!box) return;

  if (!active || !Array.isArray(active.panels) || active.panels.length === 0) {
    box.innerHTML = `<div class="hero-empty" style="margin: 20px auto;">
      <h3>等待拆解分镜或添加画格</h3>
      <p class="help-text">上方填写剧情梗概后点击「✨ AI 拆解分镜与台词」，LLM 将自动规划每格景别、干净的无文字视觉 Tag、出场角色站位与独立中文对白气泡。</p>
    </div>`;
    return;
  }

  box.innerHTML = active.panels
    .map((panel) => {
      const selectedImg = panel.selectedImageId
        ? state.history.find((h) => h.id === panel.selectedImageId)
        : null;
      const candidates = (panel.candidateImageIds || [])
        .map((id) => state.history.find((h) => h.id === id))
        .filter(Boolean);

      return `
        <article class="sb-panel-card" data-panel-card="${escapeHtml(panel.id)}">
          <div class="sb-panel-visual">
            <div class="sb-panel-frame">
              ${
                selectedImg
                  ? `<img src="${escapeHtml(selectedImg.url)}" alt="第 ${panel.index} 格" data-open-panel-img="${escapeHtml(selectedImg.id)}" />`
                  : `<span>第 ${panel.index} 格 · 待生成 (${panel.width}×${panel.height})</span>`
              }
            </div>
            ${
              candidates.length > 1
                ? `<div class="sb-candidates">
                    ${candidates
                      .map(
                        (c) => `
                        <button type="button" class="sb-cand-thumb ${c.id === panel.selectedImageId ? 'is-active' : ''}" data-pick-cand="${escapeHtml(c.id)}" data-panel-id="${escapeHtml(panel.id)}" title="切换采用此候选图">
                          <img src="${escapeHtml(c.url)}" alt="" />
                        </button>`,
                      )
                      .join('')}
                  </div>`
                : ''
            }
            <button type="button" class="btn btn-sm btn-primary" data-render-panel="${escapeHtml(panel.id)}">
              🎨 ${selectedImg ? '再抽一张候选图' : '生成本格画面'}
            </button>
          </div>

          <div style="display: flex; flex-direction: column; gap: 8px; min-width: 0;">
            <div class="toolbar-row">
              <div class="inline-group" style="flex: 1; flex-wrap: wrap;">
                <span class="badge">#${panel.index}</span>
                <input type="text" data-p-field="captionTitle" value="${escapeHtml(panel.captionTitle)}" style="max-width: 200px; font-weight: 600;" />
                <select data-p-field="aspect" style="width: 145px;">
                  <option value="portrait" ${panel.aspect === 'portrait' ? 'selected' : ''}>竖格 832×1216</option>
                  <option value="landscape" ${panel.aspect === 'landscape' ? 'selected' : ''}>横格 1216×832</option>
                  <option value="square" ${panel.aspect === 'square' ? 'selected' : ''}>方格 1024×1024</option>
                  <option value="wide" ${panel.aspect === 'wide' ? 'selected' : ''}>超宽 1344×768</option>
                  <option value="tall" ${panel.aspect === 'tall' ? 'selected' : ''}>长竖 768×1344</option>
                </select>
              </div>
              <div class="inline-group">
                <button type="button" class="btn btn-sm" data-save-panel="${escapeHtml(panel.id)}">保存本格</button>
                <button type="button" class="btn btn-sm btn-danger" data-remove-panel="${escapeHtml(panel.id)}">删格</button>
              </div>
            </div>

            <div class="field">
              <span class="field-label">本格环境与构图 Danbooru Tags（生图自动注入 no text 防假字）</span>
              <textarea rows="2" data-p-field="scene">${escapeHtml(panel.scene || '')}</textarea>
            </div>

            <div class="field">
              <div class="field-label">
                <span>出场角色与 X/Y 站位 (${(panel.characters || []).length})</span>
                <button type="button" class="btn btn-sm btn-ghost" data-add-p-char="${escapeHtml(panel.id)}">+ 加角色</button>
              </div>
              <div class="slot-list" data-p-chars="${escapeHtml(panel.id)}">
                ${(panel.characters || [])
                  .map(
                    (ch, cIdx) => `
                    <div class="inline-group" data-p-char-row="${cIdx}">
                      <input type="text" data-pc-name value="${escapeHtml(ch.name)}" placeholder="角色名" style="width: 105px;" />
                      <input type="text" data-pc-prompt value="${escapeHtml(ch.prompt)}" placeholder="角色本格表情与动作 Tags…" style="flex: 1;" />
                      <input type="number" data-pc-x min="0" max="1" step="0.05" value="${Number(ch.center?.x ?? 0.5).toFixed(2)}" style="width: 64px;" title="X 站位" />
                      <input type="number" data-pc-y min="0" max="1" step="0.05" value="${Number(ch.center?.y ?? 0.5).toFixed(2)}" style="width: 64px;" title="Y 站位" />
                      <button type="button" class="btn btn-sm btn-danger" data-del-p-char="${cIdx}" data-panel-id="${escapeHtml(panel.id)}">✕</button>
                    </div>
                  `,
                  )
                  .join('')}
              </div>
            </div>

            <div class="field">
              <div class="field-label">
                <span>独立对白与旁白台词（不发给生图，直接进入排版气泡层）</span>
                <button type="button" class="btn btn-sm btn-ghost" data-add-p-dlg="${escapeHtml(panel.id)}">+ 加台词</button>
              </div>
              <div class="sb-dialogue-list" data-p-dlgs="${escapeHtml(panel.id)}">
                ${(panel.dialogues || [])
                  .map(
                    (d, dIdx) => `
                    <div class="sb-dialogue-row" data-p-dlg-row="${dIdx}">
                      <input type="text" data-pd-speaker value="${escapeHtml(d.speaker)}" placeholder="说话人" />
                      <select data-pd-kind>
                        <option value="speech" ${d.kind === 'speech' ? 'selected' : ''}>对白泡</option>
                        <option value="thought" ${d.kind === 'thought' ? 'selected' : ''}>心声泡</option>
                        <option value="shout" ${d.kind === 'shout' ? 'selected' : ''}>呐喊框</option>
                        <option value="narration" ${d.kind === 'narration' ? 'selected' : ''}>旁白框</option>
                      </select>
                      <input type="text" data-pd-text value="${escapeHtml(d.text)}" placeholder="输入台词内容…" />
                      <button type="button" class="btn btn-sm btn-danger" data-del-p-dlg="${dIdx}" data-panel-id="${escapeHtml(panel.id)}">✕</button>
                    </div>
                  `,
                  )
                  .join('')}
              </div>
            </div>
          </div>
        </article>
      `;
    })
    .join('');
}

function collectPanelPatchFromDom(cardEl, existingPanel) {
  const captionTitle = cardEl.querySelector('[data-p-field="captionTitle"]')?.value?.trim() || '';
  const aspect = cardEl.querySelector('[data-p-field="aspect"]')?.value || 'portrait';
  const scene = cardEl.querySelector('[data-p-field="scene"]')?.value?.trim() || '';

  const characters = Array.from(cardEl.querySelectorAll('[data-p-char-row]')).map((row) => ({
    name: row.querySelector('[data-pc-name]')?.value?.trim() || '',
    prompt: row.querySelector('[data-pc-prompt]')?.value?.trim() || '',
    center: {
      x: Number(row.querySelector('[data-pc-x]')?.value ?? 0.5),
      y: Number(row.querySelector('[data-pc-y]')?.value ?? 0.5),
    },
  }));

  const existingDlgs = existingPanel?.dialogues || [];
  const dialogues = Array.from(cardEl.querySelectorAll('[data-p-dlg-row]'))
    .map((row, idx) => {
      const prev = existingDlgs[idx] || {};
      return {
        ...prev,
        speaker: row.querySelector('[data-pd-speaker]')?.value?.trim() || '',
        kind: row.querySelector('[data-pd-kind]')?.value || 'speech',
        text: row.querySelector('[data-pd-text]')?.value?.trim() || '',
      };
    })
    .filter((d) => d.text);

  return { captionTitle, aspect, scene, characters, dialogues };
}

/* Initialization ---------------------------------------------------------- */

export function initComicStudio() {
  // Sub-tab switcher: Script vs Composer
  document.querySelectorAll('[data-comic-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.comicTab;
      document.querySelectorAll('[data-comic-tab]').forEach((b) => {
        b.classList.toggle('is-active', b === btn);
      });
      document.getElementById('comic-pane-script').hidden = mode !== 'script';
      document.getElementById('comic-pane-composer').hidden = mode !== 'composer';
      if (mode === 'composer') {
        emit('composer:activated', getActiveComic());
      }
    });
  });

  // Select project from sidebar
  document.getElementById('comic-project-list')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-select-comic]');
    if (!btn) return;
    state.activeComicId = btn.dataset.selectComic;
    renderComicStudio();
  });

  // Create new blank comic project
  document.getElementById('btn-new-comic')?.addEventListener('click', async () => {
    try {
      const res = await api('POST', '/api/comics', {
        title: `新漫画工程 ${state.comics.length + 1}`,
        format: draftFormat || 'webtoon',
        panels: [],
      });
      state.comics = res.comics || [];
      state.activeComicId = res.comic.id;
      renderComicStudio();
      toast('已新建漫画工程。', 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  // Format selector cards
  document.getElementById('comic-format-cards')?.addEventListener('click', (e) => {
    const card = e.target.closest('[data-format]');
    if (!card) return;
    draftFormat = card.dataset.format;
    document.querySelectorAll('#comic-format-cards .format-card').forEach((c) => {
      c.classList.toggle('is-active', c === card);
    });
    document.getElementById('comic-format-badge').textContent = FORMAT_LABELS[draftFormat] || draftFormat;
    document.getElementById('comic-style-tags').value = FORMAT_DEFAULT_STYLE[draftFormat] || '';
    const countEl = document.getElementById('comic-panel-count');
    if (draftFormat === '4koma') {
      countEl.value = '4';
      countEl.disabled = true;
    } else {
      countEl.disabled = false;
    }
  });

  // Cast chips toggle
  document.getElementById('comic-cast-chips')?.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-toggle-cast]');
    if (!chip) return;
    const id = chip.dataset.toggleCast;
    if (draftCastIds.has(id)) draftCastIds.delete(id);
    else draftCastIds.add(id);
    chip.classList.toggle('is-selected', draftCastIds.has(id));
    const ch = state.characters.find((c) => c.id === id);
    if (ch) chip.textContent = `${draftCastIds.has(id) ? '✓ ' : '+ '}${ch.name}`;
  });

  // Save comic project metadata
  document.getElementById('btn-save-comic-meta')?.addEventListener('click', async () => {
    const active = getActiveComic();
    try {
      const res = await api('POST', '/api/comics', {
        ...(active || {}),
        id: active?.id,
        title: document.getElementById('comic-active-title').value.trim() || '未命名漫画',
        format: draftFormat,
        sceneAnchor: document.getElementById('comic-scene-anchor').value.trim(),
        styleTags: document.getElementById('comic-style-tags').value.trim(),
        styleReferenceAssetId: document.getElementById('comic-style-ref-select').value,
        synopsis: document.getElementById('comic-synopsis-input').value,
        castCharacterIds: [...draftCastIds],
      });
      state.comics = res.comics || [];
      state.activeComicId = res.comic.id;
      renderComicStudio();
      toast('漫画工程设置已保存。', 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  // Delete comic project
  document.getElementById('btn-delete-comic')?.addEventListener('click', async () => {
    const active = getActiveComic();
    if (!active) return;
    const ok = await askConfirm('删除漫画工程', `确定删除工程「${active.title}」吗？已生成的画廊单格原图不会被删除。`);
    if (!ok) return;
    try {
      const res = await api('DELETE', `/api/comics/${encodeURIComponent(active.id)}`);
      state.comics = res.comics || [];
      state.activeComicId = state.comics[0]?.id || '';
      renderComicStudio();
      toast('漫画工程已删除。');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  // AI Plan Storyboard & Dialogues
  document.getElementById('btn-plan-comic')?.addEventListener('click', async (e) => {
    const synopsis = document.getElementById('comic-synopsis-input').value.trim();
    if (!synopsis) {
      toast('请先输入一段剧情梗概或小剧场描述。', 'warn');
      document.getElementById('comic-synopsis-input').focus();
      return;
    }
    const btn = e.currentTarget;
    const active = getActiveComic();
    btn.disabled = true;
    const origText = btn.textContent;
    btn.textContent = 'AI 正在拆解分镜与台词…';
    try {
      const res = await api('POST', '/api/comics/plan', {
        comicId: active?.id || undefined,
        title: document.getElementById('comic-active-title').value.trim(),
        format: draftFormat,
        panelCount: Number(document.getElementById('comic-panel-count').value) || 4,
        sceneAnchor: document.getElementById('comic-scene-anchor').value.trim(),
        styleTags: document.getElementById('comic-style-tags').value.trim(),
        styleReferenceAssetId: document.getElementById('comic-style-ref-select').value,
        castCharacterIds: [...draftCastIds],
        synopsis,
      });
      state.comics = res.comics || [];
      state.activeComicId = res.comic.id;
      renderComicStudio();
      toast(`已拆解为 ${res.comic.panels.length} 格分镜脚本！确认或微调后即可逐格/批量生图。`, 'success', 4500);
    } catch (error) {
      toast(error.message, 'error', 5200);
    } finally {
      btn.disabled = false;
      btn.textContent = origText;
    }
  });

  // Add manual blank panel
  document.getElementById('btn-add-blank-panel')?.addEventListener('click', async () => {
    const active = getActiveComic();
    const panels = [...(active?.panels || [])];
    panels.push({
      captionTitle: `第 ${panels.length + 1} 格`,
      aspect: draftFormat === '4koma' ? 'landscape' : 'portrait',
      scene: 'indoors, clean composition',
      characters: [],
      dialogues: [],
    });
    try {
      const res = await api('POST', '/api/comics', {
        ...(active || {}),
        id: active?.id,
        title: document.getElementById('comic-active-title').value.trim() || '新分镜漫画',
        format: draftFormat,
        sceneAnchor: document.getElementById('comic-scene-anchor').value.trim(),
        styleTags: document.getElementById('comic-style-tags').value.trim(),
        castCharacterIds: [...draftCastIds],
        panels,
      });
      state.comics = res.comics || [];
      state.activeComicId = res.comic.id;
      renderComicStudio();
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  // Batch enqueue panels
  const enqueuePanels = async ({ onlyMissing = false, panelIds = undefined } = {}) => {
    const active = getActiveComic();
    if (!active) return toast('请先创建或拆解一部漫画工程。', 'warn');
    try {
      const res = await api('POST', `/api/comics/${encodeURIComponent(active.id)}/enqueue`, {
        onlyMissing,
        panelIds,
        useReferences: Boolean(document.getElementById('comic-use-refs-check')?.checked),
        albumId: document.getElementById('comic-target-album')?.value || null,
        model: document.getElementById('studio-nai-model')?.value || undefined,
      });
      emit('jobs:kick');
      toast(`已将 ${res.enqueuedCount} 格分镜排入生成队列！`, 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  };

  document.getElementById('btn-enqueue-missing-panels')?.addEventListener('click', () =>
    enqueuePanels({ onlyMissing: true }),
  );
  document.getElementById('btn-enqueue-all-panels')?.addEventListener('click', () =>
    enqueuePanels({ onlyMissing: false }),
  );

  // Panel cards event delegation
  document.getElementById('comic-panels-container')?.addEventListener('click', async (e) => {
    const active = getActiveComic();
    if (!active) return;

    const openImg = e.target.closest('[data-open-panel-img]');
    if (openImg) {
      emit('lightbox:open', openImg.dataset.openPanelImg);
      return;
    }

    const pickCand = e.target.closest('[data-pick-cand]');
    if (pickCand) {
      const res = await api(
        'PATCH',
        `/api/comics/${encodeURIComponent(active.id)}/panels/${encodeURIComponent(pickCand.dataset.panelId)}`,
        { selectedImageId: pickCand.dataset.pickCand },
      ).catch((err) => toast(err.message, 'error'));
      if (res) {
        const idx = state.comics.findIndex((c) => c.id === active.id);
        if (idx >= 0) state.comics[idx] = res.comic;
        renderComicStudio();
      }
      return;
    }

    const saveBtn = e.target.closest('[data-save-panel]');
    if (saveBtn) {
      const panelId = saveBtn.dataset.savePanel;
      const cardEl = saveBtn.closest('[data-panel-card]');
      const existingPanel = active.panels.find((p) => p.id === panelId);
      const patch = collectPanelPatchFromDom(cardEl, existingPanel);
      try {
        const res = await api(
          'PATCH',
          `/api/comics/${encodeURIComponent(active.id)}/panels/${encodeURIComponent(panelId)}`,
          patch,
        );
        const idx = state.comics.findIndex((c) => c.id === active.id);
        if (idx >= 0) state.comics[idx] = res.comic;
        renderComicStudio();
        toast('本格分镜与台词已保存。', 'success');
      } catch (error) {
        toast(error.message, 'error');
      }
      return;
    }

    const renderBtn = e.target.closest('[data-render-panel]');
    if (renderBtn) {
      const panelId = renderBtn.dataset.renderPanel;
      const cardEl = renderBtn.closest('[data-panel-card]');
      const existingPanel = active.panels.find((p) => p.id === panelId);
      const patch = collectPanelPatchFromDom(cardEl, existingPanel);
      try {
        const saved = await api(
          'PATCH',
          `/api/comics/${encodeURIComponent(active.id)}/panels/${encodeURIComponent(panelId)}`,
          patch,
        );
        const idx = state.comics.findIndex((c) => c.id === active.id);
        if (idx >= 0) state.comics[idx] = saved.comic;
        await enqueuePanels({ panelIds: [panelId] });
      } catch (error) {
        toast(error.message, 'error');
      }
      return;
    }

    const removePanelBtn = e.target.closest('[data-remove-panel]');
    if (removePanelBtn) {
      const nextPanels = active.panels.filter((p) => p.id !== removePanelBtn.dataset.removePanel);
      const res = await api('POST', '/api/comics', { ...active, panels: nextPanels });
      state.comics = res.comics || [];
      renderComicStudio();
      return;
    }

    const addCharBtn = e.target.closest('[data-add-p-char]');
    if (addCharBtn) {
      const panelId = addCharBtn.dataset.addPChar;
      const cardEl = addCharBtn.closest('[data-panel-card]');
      const existingPanel = active.panels.find((p) => p.id === panelId);
      const patch = collectPanelPatchFromDom(cardEl, existingPanel);
      patch.characters.push({ name: `角色 ${patch.characters.length + 1}`, prompt: '1girl', center: { x: 0.5, y: 0.5 } });
      const res = await api('PATCH', `/api/comics/${encodeURIComponent(active.id)}/panels/${encodeURIComponent(panelId)}`, patch);
      const idx = state.comics.findIndex((c) => c.id === active.id);
      if (idx >= 0) state.comics[idx] = res.comic;
      renderComicStudio();
      return;
    }

    const delCharBtn = e.target.closest('[data-del-p-char]');
    if (delCharBtn) {
      const panelId = delCharBtn.dataset.panelId;
      const cardEl = delCharBtn.closest('[data-panel-card]');
      const existingPanel = active.panels.find((p) => p.id === panelId);
      const patch = collectPanelPatchFromDom(cardEl, existingPanel);
      patch.characters.splice(Number(delCharBtn.dataset.delPChar), 1);
      const res = await api('PATCH', `/api/comics/${encodeURIComponent(active.id)}/panels/${encodeURIComponent(panelId)}`, patch);
      const idx = state.comics.findIndex((c) => c.id === active.id);
      if (idx >= 0) state.comics[idx] = res.comic;
      renderComicStudio();
      return;
    }

    const addDlgBtn = e.target.closest('[data-add-p-dlg]');
    if (addDlgBtn) {
      const panelId = addDlgBtn.dataset.addPDlg;
      const cardEl = addDlgBtn.closest('[data-panel-card]');
      const existingPanel = active.panels.find((p) => p.id === panelId);
      const patch = collectPanelPatchFromDom(cardEl, existingPanel);
      patch.dialogues.push({
        speaker: '',
        kind: 'speech',
        text: '新台词…',
        vertical: active.format === 'manga',
      });
      const res = await api('PATCH', `/api/comics/${encodeURIComponent(active.id)}/panels/${encodeURIComponent(panelId)}`, patch);
      const idx = state.comics.findIndex((c) => c.id === active.id);
      if (idx >= 0) state.comics[idx] = res.comic;
      renderComicStudio();
      return;
    }

    const delDlgBtn = e.target.closest('[data-del-p-dlg]');
    if (delDlgBtn) {
      const panelId = delDlgBtn.dataset.panelId;
      const cardEl = delDlgBtn.closest('[data-panel-card]');
      const existingPanel = active.panels.find((p) => p.id === panelId);
      const patch = collectPanelPatchFromDom(cardEl, existingPanel);
      patch.dialogues.splice(Number(delDlgBtn.dataset.delPDlg), 1);
      const res = await api('PATCH', `/api/comics/${encodeURIComponent(active.id)}/panels/${encodeURIComponent(panelId)}`, patch);
      const idx = state.comics.findIndex((c) => c.id === active.id);
      if (idx >= 0) state.comics[idx] = res.comic;
      renderComicStudio();
    }
  });

  on('state:assets', () => renderCastSelectorAndStyleRefs(getActiveComic()));
  on('state:comics', renderComicStudio);
}
