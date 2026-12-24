/* ==========================================================================
   NAI Atelier v3.0 — Dual-Anchored Character Library & Precise Reference Vault
   ========================================================================== */

import {
  state,
  api,
  on,
  emit,
  toast,
  askConfirm,
  escapeHtml,
  downloadFromApi,
} from './api.js?v=3.0.1-3';
import { prepareReferenceImage } from './image-prep.js?v=3.0.1-3';

let editingOutfits = [];

function updateAssetsTabCount() {
  const pill = document.getElementById('nav-count-assets');
  if (pill) pill.textContent = String(state.characters.length + state.references.length);
}

/* Character Library Grid -------------------------------------------------- */

export function renderCharacterLibrary() {
  updateAssetsTabCount();
  const grid = document.getElementById('char-library-grid');
  if (!grid) return;
  const q = (document.getElementById('char-search-input')?.value || '').trim().toLowerCase();

  const filtered = state.characters.filter((c) => {
    if (!q) return true;
    return [c.name, ...(c.aliases || []), c.danbooruTag, c.appearance, c.notes]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
      .includes(q);
  });

  if (filtered.length === 0) {
    grid.innerHTML = `<div class="hero-empty" style="margin: 24px auto;">
      <h3>${state.characters.length === 0 ? '尚未创建角色档案' : '没有匹配的角色'}</h3>
      <p class="help-text">新建角色后，可同时固定发色/瞳色等外貌 Danbooru Tag、多套换装方案，并绑定专属角色参考图，在灵感工坊与漫画分镜台一键复用。</p>
    </div>`;
    return;
  }

  grid.innerHTML = `<div class="char-lib-grid">${filtered
    .map((ch) => {
      const refAsset = ch.referenceAssetId
        ? state.references.find((r) => r.id === ch.referenceAssetId)
        : null;
      const outfitsText = ch.outfits?.length ? `${ch.outfits.length} 套服装` : '默认外观';
      return `
        <article class="char-lib-card">
          <div class="char-avatar">
            ${
              refAsset
                ? `<img src="${escapeHtml(refAsset.url)}" alt="${escapeHtml(ch.name)}" loading="lazy" />`
                : `<span>${escapeHtml(ch.gender || '1girl')}</span>`
            }
          </div>
          <div style="display: flex; flex-direction: column; gap: 5px; flex: 1; min-width: 0;">
            <div class="inline-group" style="justify-content: space-between;">
              <strong style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(ch.name)}</strong>
              <span class="badge">${escapeHtml(outfitsText)}</span>
            </div>
            <p class="help-text" style="display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;">
              ${escapeHtml([ch.danbooruTag, ch.appearance].filter(Boolean).join(', ') || '未填写外貌 Tags')}
            </p>
            <div class="inline-group" style="flex-wrap: wrap; margin-top: auto;">
              <button type="button" class="btn btn-sm btn-primary" data-send-char="${escapeHtml(ch.id)}">派往工坊</button>
              <button type="button" class="btn btn-sm" data-edit-char="${escapeHtml(ch.id)}">编辑</button>
              <button type="button" class="btn btn-sm btn-danger" data-del-char="${escapeHtml(ch.id)}">删除</button>
            </div>
          </div>
        </article>
      `;
    })
    .join('')}</div>`;
}

/* Character Modal & Multi-Outfit Editor ----------------------------------- */

function buildReferenceAssetSelectOptions(selectedId, filterMode = '') {
  const list = filterMode
    ? state.references.filter((r) => r.mode === filterMode || r.mode === 'character&style')
    : state.references;
  return (
    `<option value="">（不绑定精确参考图）</option>` +
    list
      .map(
        (r) =>
          `<option value="${escapeHtml(r.id)}" ${r.id === selectedId ? 'selected' : ''}>${escapeHtml(r.name)} [${escapeHtml(r.mode)}]</option>`,
      )
      .join('')
  );
}

function renderOutfitsEditor() {
  const container = document.getElementById('char-outfits-editor');
  if (!container) return;
  if (editingOutfits.length === 0) {
    container.innerHTML = `<p class="help-text">尚未添加换装方案（例如：校服、战斗服、睡衣）。</p>`;
    return;
  }
  container.innerHTML = editingOutfits
    .map(
      (o, idx) => `
      <div class="slot-card">
        <div class="field-row">
          <input type="text" data-outfit-field="name" data-idx="${idx}" value="${escapeHtml(o.name)}" placeholder="服装名称（如：冬装校服）" />
          <div class="inline-group">
            <select data-outfit-field="referenceAssetId" data-idx="${idx}" title="绑定 V5 服装精确参考图">
              ${buildReferenceAssetSelectOptions(o.referenceAssetId || '')}
            </select>
            <button type="button" class="btn btn-sm btn-danger" data-del-outfit="${idx}">✕</button>
          </div>
        </div>
        <input type="text" data-outfit-field="tags" data-idx="${idx}" value="${escapeHtml(o.tags)}" placeholder="服装 Danbooru Tags（如：serafuku, pleated_skirt, red_neckerchief）" />
      </div>
    `,
    )
    .join('');
}

function openCharacterModal(character = null) {
  const modal = document.getElementById('character-modal');
  if (!modal) return;
  document.getElementById('char-modal-title').textContent = character ? `编辑角色：${character.name}` : '新建角色档案';
  document.getElementById('char-edit-id').value = character?.id || '';
  document.getElementById('char-edit-name').value = character?.name || '';
  document.getElementById('char-edit-aliases').value = (character?.aliases || []).join(', ');
  document.getElementById('char-edit-gender').value = character?.gender || '1girl';
  document.getElementById('char-edit-danbooru').value = character?.danbooruTag || '';
  document.getElementById('char-edit-appearance').value = character?.appearance || '';
  document.getElementById('char-edit-negative').value = character?.negativeTags || '';
  document.getElementById('char-edit-x').value = String(character?.defaultCenter?.x ?? 0.5);
  document.getElementById('char-edit-y').value = String(character?.defaultCenter?.y ?? 0.5);
  document.getElementById('char-edit-notes').value = character?.notes || '';

  const refSel = document.getElementById('char-edit-ref-asset');
  refSel.innerHTML = buildReferenceAssetSelectOptions(character?.referenceAssetId || '');

  editingOutfits = Array.isArray(character?.outfits)
    ? character.outfits.map((o) => ({ ...o }))
    : [];
  renderOutfitsEditor();
  modal.showModal();
}

/* Reference Vault Grid ---------------------------------------------------- */

export function renderReferenceVault() {
  updateAssetsTabCount();
  const grid = document.getElementById('vault-library-grid');
  const countLabel = document.getElementById('vault-count-label');
  if (!grid) return;

  const filter = document.getElementById('vault-mode-filter')?.value || 'all';
  const items = state.references.filter((r) => filter === 'all' || r.mode === filter);
  if (countLabel) countLabel.textContent = `${items.length} / ${state.references.length} 项资产`;

  if (items.length === 0) {
    grid.innerHTML = `<div class="hero-empty" style="margin: 24px auto;">
      <h3>参考图资产柜为空</h3>
      <p class="help-text">上传人设图、画风样张或服装设定图（也可从画廊作品详情一键存入），上传时会自动完成 V5 1MP 标准桶裁切。</p>
    </div>`;
    return;
  }

  grid.innerHTML = `<div class="vault-grid">${items
    .map(
      (item) => `
      <article class="vault-card">
        <img src="${escapeHtml(item.url)}" alt="${escapeHtml(item.name)}" loading="lazy" />
        <div class="vault-card-body">
          <strong style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</strong>
          <select data-vault-mode="${escapeHtml(item.id)}" style="padding: 3px 6px; font-size: 11px;">
            <option value="character&style" ${item.mode === 'character&style' ? 'selected' : ''}>角色&画风</option>
            <option value="character" ${item.mode === 'character' ? 'selected' : ''}>仅角色</option>
            <option value="outfit" ${item.mode === 'outfit' ? 'selected' : ''}>仅服装 (V5)</option>
            <option value="style" ${item.mode === 'style' ? 'selected' : ''}>仅画风</option>
          </select>
          <div class="inline-group" style="justify-content: space-between;">
            <button type="button" class="btn btn-sm btn-primary" data-send-vault="${escapeHtml(item.id)}" style="flex: 1;">挂入工坊</button>
            <button type="button" class="btn btn-sm btn-danger" data-del-vault="${escapeHtml(item.id)}">✕</button>
          </div>
        </div>
      </article>
    `,
    )
    .join('')}</div>`;
}

/* Initialization ---------------------------------------------------------- */

export function initCharactersAndVault() {
  document.getElementById('char-search-input')?.addEventListener('input', renderCharacterLibrary);
  document.getElementById('btn-new-character')?.addEventListener('click', () => openCharacterModal(null));

  document.getElementById('btn-char-add-outfit')?.addEventListener('click', () => {
    editingOutfits.push({ id: '', name: '', tags: '', referenceAssetId: '' });
    renderOutfitsEditor();
  });

  document.getElementById('char-outfits-editor')?.addEventListener('input', (e) => {
    const idx = Number(e.target.dataset.idx);
    const field = e.target.dataset.outfitField;
    if (editingOutfits[idx] && field) {
      editingOutfits[idx][field] = e.target.value;
    }
  });

  document.getElementById('char-outfits-editor')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-del-outfit]');
    if (!btn) return;
    editingOutfits.splice(Number(btn.dataset.delOutfit), 1);
    renderOutfitsEditor();
  });

  document.getElementById('character-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const payload = {
        id: document.getElementById('char-edit-id').value || undefined,
        name: document.getElementById('char-edit-name').value.trim(),
        aliases: document.getElementById('char-edit-aliases').value
          .split(/[,，]/)
          .map((s) => s.trim())
          .filter(Boolean),
        gender: document.getElementById('char-edit-gender').value,
        danbooruTag: document.getElementById('char-edit-danbooru').value.trim(),
        appearance: document.getElementById('char-edit-appearance').value.trim(),
        negativeTags: document.getElementById('char-edit-negative').value.trim(),
        referenceAssetId: document.getElementById('char-edit-ref-asset').value,
        defaultCenter: {
          x: Number(document.getElementById('char-edit-x').value) || 0.5,
          y: Number(document.getElementById('char-edit-y').value) || 0.5,
        },
        outfits: editingOutfits.filter((o) => o.name.trim() || o.tags.trim()),
        notes: document.getElementById('char-edit-notes').value.trim(),
      };
      const res = await api('POST', '/api/characters', payload);
      state.characters = res.characters || [];
      document.getElementById('character-modal')?.close();
      emit('state:assets');
      toast(`角色「${res.character.name}」已保存！`, 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  document.getElementById('char-library-grid')?.addEventListener('click', async (e) => {
    const sendBtn = e.target.closest('[data-send-char]');
    if (sendBtn) {
      emit('studio:send-character', { characterId: sendBtn.dataset.sendChar });
      toast('已派入灵感工坊角色槽！', 'success');
      return;
    }
    const editBtn = e.target.closest('[data-edit-char]');
    if (editBtn) {
      const ch = state.characters.find((c) => c.id === editBtn.dataset.editChar);
      if (ch) openCharacterModal(ch);
      return;
    }
    const delBtn = e.target.closest('[data-del-char]');
    if (delBtn) {
      const ch = state.characters.find((c) => c.id === delBtn.dataset.delChar);
      if (!ch) return;
      const ok = await askConfirm('删除角色档案', `确定删除角色「${ch.name}」吗？已生成的画廊作品不受影响。`);
      if (!ok) return;
      try {
        const res = await api('DELETE', `/api/characters/${encodeURIComponent(ch.id)}`);
        state.characters = res.characters || [];
        emit('state:assets');
        toast('角色档案已删除。');
      } catch (error) {
        toast(error.message, 'error');
      }
    }
  });

  // Character Import / Export
  document.getElementById('btn-export-characters')?.addEventListener('click', async () => {
    try {
      await downloadFromApi('/api/characters/export', 'nai-atelier-characters.json');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  const charImportInput = document.getElementById('char-import-file');
  document.getElementById('btn-import-characters')?.addEventListener('click', () => charImportInput?.click());
  charImportInput?.addEventListener('change', async () => {
    const file = charImportInput.files?.[0];
    charImportInput.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      const res = await api('POST', '/api/characters/import', { text });
      state.characters = res.characters || [];
      emit('state:assets');
      toast(`导入完成：新增 ${res.added} 个角色（跳过 ${res.skipped} 个）。`, 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  // Reference Vault actions
  document.getElementById('vault-mode-filter')?.addEventListener('change', renderReferenceVault);

  const vaultFileInput = document.getElementById('vault-ref-file-input');
  document.getElementById('btn-upload-vault-ref')?.addEventListener('click', () => vaultFileInput?.click());
  vaultFileInput?.addEventListener('change', async () => {
    const files = Array.from(vaultFileInput.files || []);
    vaultFileInput.value = '';
    if (!files.length) return;
    const defaultMode =
      document.getElementById('vault-mode-filter')?.value !== 'all'
        ? document.getElementById('vault-mode-filter').value
        : 'character&style';
    for (const file of files) {
      try {
        const prepped = await prepareReferenceImage(file, 'nai-diffusion-5-full');
        const res = await api('POST', '/api/references', {
          name: file.name.replace(/\.[^.]+$/, ''),
          mode: defaultMode,
          preferSameOutfit: true,
          defaultStrength: 1,
          width: prepped.width,
          height: prepped.height,
          imageBase64: prepped.dataUrl,
        });
        state.references = res.items || [];
      } catch (error) {
        toast(error.message, 'error');
      }
    }
    emit('state:assets');
    toast(`已预处理并存入 ${files.length} 张参考图资产。`, 'success');
  });

  document.getElementById('vault-library-grid')?.addEventListener('change', async (e) => {
    const id = e.target.dataset.vaultMode;
    if (!id) return;
    try {
      const res = await api('PATCH', `/api/references/${encodeURIComponent(id)}`, {
        mode: e.target.value,
      });
      state.references = res.items || [];
      emit('state:assets');
      toast('已更新参考图默认类型。', 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  document.getElementById('vault-library-grid')?.addEventListener('click', async (e) => {
    const sendBtn = e.target.closest('[data-send-vault]');
    if (sendBtn) {
      const asset = state.references.find((r) => r.id === sendBtn.dataset.sendVault);
      if (asset) {
        emit('studio:send-reference', asset);
        toast(`已将「${asset.name}」挂载至工坊精确参考槽！`, 'success');
      }
      return;
    }
    const delBtn = e.target.closest('[data-del-vault]');
    if (delBtn) {
      const asset = state.references.find((r) => r.id === delBtn.dataset.delVault);
      if (!asset) return;
      const ok = await askConfirm('删除参考图资产', `确定从本地资产柜移除「${asset.name}」吗？`);
      if (!ok) return;
      try {
        const res = await api('DELETE', `/api/references/${encodeURIComponent(asset.id)}`);
        state.references = res.items || [];
        emit('state:assets');
        toast('参考图资产已删除。');
      } catch (error) {
        toast(error.message, 'error');
      }
    }
  });

  on('state:assets', () => {
    renderCharacterLibrary();
    renderReferenceVault();
  });
}
