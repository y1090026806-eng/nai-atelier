/* ==========================================================================
   NAI Atelier v3.0 — Studio View (Params, 2D Coord Pad, Precise Ref, Img2Img, Queue)
   ========================================================================== */

import {
  state,
  api,
  on,
  emit,
  toast,
  escapeHtml,
  getModelCapability,
  resolveItemNaturalMeta,
  copyTextToClipboard,
} from './api.js?v=3.1.0';
import { prepareReferenceImage, prepareImg2ImgCanvas } from './image-prep.js?v=3.1.0';

let pollTimer = null;
let lastRunningIds = new Set();

function uid() {
  return `slot-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

/* Studio Parameters & Model Capability Locking ---------------------------- */

function toList(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') return Object.values(value);
  return [];
}

export function populateStudioCapabilities() {
  const modelSelect = document.getElementById('studio-nai-model');
  const setNaiModelSelect = document.getElementById('set-nai-model');
  const lbModelSelect = document.getElementById('lb-rerender-model');
  const qualSelect = document.getElementById('studio-quality-preset');
  const setQualSelect = document.getElementById('set-nai-quality-preset');
  const ucSelect = document.getElementById('studio-uc-preset');
  const setUcSelect = document.getElementById('set-nai-uc-preset');

  const modelsHtml = toList(state.capabilities.models)
    .map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.label)} (${escapeHtml(m.id)})</option>`)
    .join('');
  if (modelSelect) modelSelect.innerHTML = modelsHtml;
  if (setNaiModelSelect) setNaiModelSelect.innerHTML = modelsHtml;
  if (lbModelSelect) lbModelSelect.innerHTML = modelsHtml;

  const qualHtml = toList(state.capabilities.qualityPresets)
    .map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.label)}</option>`)
    .join('');
  if (qualSelect) qualSelect.innerHTML = qualHtml;
  if (setQualSelect) setQualSelect.innerHTML = qualHtml;

  const ucHtml = toList(state.capabilities.ucPresets)
    .map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.label)}</option>`)
    .join('');
  if (ucSelect) ucSelect.innerHTML = ucHtml;
  if (setUcSelect) setUcSelect.innerHTML = ucHtml;
}

export function syncStudioFromConfig() {
  const cfg = state.config;
  if (!cfg) return;
  const nai = cfg.novelai;

  const setVal = (id, val) => {
    const el = document.getElementById(id);
    if (el && val !== undefined && val !== null) el.value = String(val);
  };
  const setChk = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.checked = Boolean(val);
  };

  setVal('studio-nai-model', nai.model);
  setVal('studio-width', nai.width);
  setVal('studio-height', nai.height);
  setVal('studio-steps', nai.steps);
  setVal('studio-scale', nai.scale);
  setVal('studio-sampler', nai.sampler);
  setVal('studio-noise-schedule', nai.noiseSchedule);
  setVal('studio-cfg-rescale', nai.cfgRescale);
  setVal('studio-seed', nai.seed);
  setVal('studio-quality-preset', nai.qualityPresetId);
  setVal('studio-uc-preset', nai.ucPresetId);
  setChk('studio-variety-boost', nai.varietyBoost);
  setChk('studio-transparent-bg', nai.transparentBackground);
  setChk('studio-legacy-quality', nai.qualityToggle);
  setVal('studio-artist-prompt', nai.artistPrompt);
  setVal('studio-base-positive', nai.basePositive);
  setVal('studio-negative-prompt', nai.negativePrompt);
  setChk('studio-structured-toggle', cfg.llm.structuredOutput);

  syncSizePresetDropdown();
  syncPromptPresetDropdown();
  renderStudioSkillChips();
  syncSkipLlmBarState();
  applyModelCapabilityUI();
}

function syncSizePresetDropdown() {
  const w = Number(document.getElementById('studio-width')?.value) || 832;
  const h = Number(document.getElementById('studio-height')?.value) || 1216;
  const key = `${w}x${h}`;
  const presetEl = document.getElementById('studio-size-preset');
  if (!presetEl) return;
  const hasOption = Array.from(presetEl.options).some((o) => o.value === key);
  presetEl.value = hasOption ? key : 'custom';
}

export function syncPromptPresetDropdown() {
  const sel = document.getElementById('studio-prompt-preset');
  const descEl = document.getElementById('studio-prompt-preset-desc');
  if (!sel) return;
  sel.innerHTML =
    `<option value="">（当前自定义提示词块）</option>` +
    state.promptPresets.presets
      .map(
        (p) =>
          `<option value="${escapeHtml(p.id)}">${p.builtin ? '★ ' : ''}${escapeHtml(p.name)}</option>`,
      )
      .join('');
  const targetId = state.promptPresets.activeId || state.config?.llm?.activePromptPresetId || '';
  sel.value = Array.from(sel.options).some((o) => o.value === targetId) ? targetId : '';

  if (descEl) {
    const activePreset = state.promptPresets.presets.find((p) => p.id === sel.value);
    if (activePreset?.description) {
      descEl.textContent = activePreset.description;
      descEl.hidden = false;
    } else {
      descEl.textContent = '';
      descEl.hidden = true;
    }
  }
}

function getActiveSkillIds() {
  if (Array.isArray(state.config?.llm?.activeSkills)) {
    return state.config.llm.activeSkills;
  }
  return Array.isArray(state.promptPresets.activeSkills) ? state.promptPresets.activeSkills : [];
}

function renderStudioSkillChips() {
  const box = document.getElementById('studio-skill-chips');
  if (!box) return;
  const skills = Array.isArray(state.promptPresets.skills) ? state.promptPresets.skills : [];
  const activeSet = new Set(getActiveSkillIds());
  if (!skills.length) {
    box.innerHTML = `<span class="help-text">默认上下文感知已就绪</span>`;
    return;
  }
  box.innerHTML = skills
    .map((sk) => {
      const active = activeSet.has(sk.id);
      const isNsfw = sk.id === 'nsfw_explicit';
      return `<button type="button" class="skill-chip ${active ? 'is-active' : ''} ${isNsfw ? 'is-nsfw' : ''}" data-toggle-skill="${escapeHtml(sk.id)}" aria-pressed="${active ? 'true' : 'false'}" title="${escapeHtml(sk.description || sk.label)}">${active ? '✓ ' : '+ '}${escapeHtml(sk.shortLabel || sk.label)}</button>`;
    })
    .join('');
}

function syncSkipLlmBarState() {
  const skipLlm = Boolean(document.getElementById('studio-skip-llm')?.checked);
  const skillsBar = document.getElementById('studio-skills-bar');
  if (skillsBar) skillsBar.hidden = skipLlm;
}

export function syncAlbumDropdowns() {
  const options =
    `<option value="">未分类（根目录）</option>` +
    state.albums.map((a) => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.name)} (${a.count || 0})</option>`).join('');

  for (const id of ['studio-target-album', 'comic-target-album', 'gallery-batch-album', 'lb-album-select']) {
    const el = document.getElementById(id);
    if (!el) continue;
    const prev = el.value;
    el.innerHTML = options;
    if (Array.from(el.options).some((o) => o.value === prev)) {
      el.value = prev;
    }
  }
}

function applyModelCapabilityUI() {
  const modelId = document.getElementById('studio-nai-model')?.value || 'nai-diffusion-5-full';
  const cap = getModelCapability(modelId);

  const stepsEl = document.getElementById('studio-steps');
  const samplerEl = document.getElementById('studio-sampler');
  const nsEl = document.getElementById('studio-noise-schedule');
  const transEl = document.getElementById('studio-transparent-bg');
  const hintEl = document.getElementById('studio-model-lock-hint');
  const refBanner = document.getElementById('studio-ref-unsupported-banner');

  const locks = [];
  if (cap.lockedSteps) {
    stepsEl.value = String(cap.lockedSteps);
    stepsEl.disabled = true;
    locks.push(`锁定 ${cap.lockedSteps} 步`);
  } else if (stepsEl) {
    stepsEl.disabled = false;
  }

  if (cap.lockedSampler) {
    samplerEl.value = cap.lockedSampler;
    samplerEl.disabled = true;
    locks.push(`锁定 ${cap.lockedSampler}`);
  } else if (samplerEl) {
    samplerEl.disabled = false;
  }

  if (cap.lockedNoiseSchedule) {
    nsEl.value = cap.lockedNoiseSchedule;
    nsEl.disabled = true;
    locks.push(`锁定 ${cap.lockedNoiseSchedule}`);
  } else if (nsEl) {
    nsEl.disabled = false;
  }

  if (transEl) {
    transEl.disabled = !cap.supportsTransparentBackground;
    if (!cap.supportsTransparentBackground) transEl.checked = false;
  }

  if (refBanner) {
    refBanner.hidden = Boolean(cap.supportsPreciseReference);
  }

  if (hintEl) {
    if (locks.length || !cap.supportsPreciseReference) {
      const extra = !cap.supportsPreciseReference ? '不支持 Precise Reference' : '';
      hintEl.textContent = [locks.join(' / '), extra].filter(Boolean).join(' · ');
      hintEl.hidden = false;
    } else {
      hintEl.hidden = true;
    }
  }

  renderStudioReferences();
  updateGenerateButtonSubtext();
}

export function syncStudioNaiPresetDropdown(activeId = '') {
  const sel = document.getElementById('studio-nai-preset');
  if (!sel) return;
  const presets = state.config?.novelai?.presets || [];
  sel.innerHTML =
    `<option value="">（当前参数 / 未绑定预设）</option>` +
    presets
      .map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`)
      .join('');
  const desired = activeId || sel.dataset.activePresetId || '';
  if (desired && Array.from(sel.options).some((o) => o.value === desired)) {
    sel.value = desired;
    sel.dataset.activePresetId = desired;
  } else {
    sel.value = '';
    sel.dataset.activePresetId = '';
  }
}

export function collectStudioOverrides() {
  return {
    model: document.getElementById('studio-nai-model')?.value || 'nai-diffusion-5-full',
    width: Number(document.getElementById('studio-width')?.value) || 832,
    height: Number(document.getElementById('studio-height')?.value) || 1216,
    steps: Number(document.getElementById('studio-steps')?.value) || 28,
    scale: Number(document.getElementById('studio-scale')?.value) || 5,
    sampler: document.getElementById('studio-sampler')?.value || 'k_euler_ancestral',
    noiseSchedule: document.getElementById('studio-noise-schedule')?.value || 'karras',
    cfgRescale: Number(document.getElementById('studio-cfg-rescale')?.value) || 0,
    seed: Number(document.getElementById('studio-seed')?.value ?? -1),
    qualityPresetId: document.getElementById('studio-quality-preset')?.value || 'standard',
    ucPresetId: document.getElementById('studio-uc-preset')?.value || 'heavy',
    varietyBoost: Boolean(document.getElementById('studio-variety-boost')?.checked),
    transparentBackground: Boolean(document.getElementById('studio-transparent-bg')?.checked),
    qualityToggle: Boolean(document.getElementById('studio-legacy-quality')?.checked),
    artistPrompt: document.getElementById('studio-artist-prompt')?.value || '',
    basePositive: document.getElementById('studio-base-positive')?.value || '',
    negativePrompt: document.getElementById('studio-negative-prompt')?.value || '',
  };
}

function countEffectiveReferences() {
  const cap = getModelCapability(document.getElementById('studio-nai-model')?.value);
  if (!cap.supportsPreciseReference) return 0;
  const manualCount = state.studio.references.length;
  let autoBound = 0;
  if (document.getElementById('studio-auto-bind-ref')?.checked) {
    const usedIds = new Set(state.studio.references.map((r) => r.assetId).filter(Boolean));
    for (const ch of state.studio.characters) {
      if (!ch.characterId) continue;
      const libChar = state.characters.find((c) => c.id === ch.characterId);
      if (!libChar) continue;
      if (libChar.referenceAssetId && !usedIds.has(libChar.referenceAssetId)) {
        usedIds.add(libChar.referenceAssetId);
        autoBound += 1;
      }
      if (cap.supportsOutfitReference && ch.outfitId) {
        const outfit = libChar.outfits?.find((o) => o.id === ch.outfitId);
        if (outfit?.referenceAssetId && !usedIds.has(outfit.referenceAssetId)) {
          usedIds.add(outfit.referenceAssetId);
          autoBound += 1;
        }
      }
    }
  }
  return manualCount + autoBound;
}

function updateGenerateButtonSubtext() {
  const sub = document.getElementById('studio-gen-sub');
  const anlasBadge = document.getElementById('cond-anlas-badge');
  const modelId = document.getElementById('studio-nai-model')?.value || 'nai-diffusion-5-full';
  const cap = getModelCapability(modelId);
  const skipLlm = document.getElementById('studio-skip-llm')?.checked;
  const refCount = countEffectiveReferences();

  if (anlasBadge) {
    if (refCount > 0) {
      anlasBadge.hidden = false;
      anlasBadge.textContent = `+${refCount * 5} Anlas (${refCount}图)`;
    } else {
      anlasBadge.hidden = true;
    }
  }

  if (sub) {
    const skillCount = skipLlm ? 0 : getActiveSkillIds().length;
    const llmLabel = skipLlm
      ? '直出 Tags'
      : skillCount > 0
        ? `LLM 编剧 (+${skillCount}技能)`
        : 'LLM 编剧';
    const parts = [llmLabel, cap.label.replace('NovelAI Diffusion ', '')];
    if (state.studio.img2img) parts.push('Img2Img');
    if (refCount > 0) parts.push(`+${refCount * 5} Anlas`);
    sub.textContent = parts.join(' · ');
  }
}

/* Conditioning Tab 1: Characters + Interactive 2D Coordinate Pad ---------- */

export function syncStudioAssetPickers() {
  const charSel = document.getElementById('studio-char-picker');
  const outfitSel = document.getElementById('studio-char-outfit-picker');
  const refSel = document.getElementById('studio-ref-vault-picker');

  if (charSel) {
    charSel.innerHTML = state.characters.length
      ? state.characters
          .map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}</option>`)
          .join('')
      : `<option value="">（角色库暂无档案）</option>`;
    updateOutfitPickerForChar(charSel.value);
  }
  if (outfitSel && !state.characters.length) {
    outfitSel.hidden = true;
  }

  if (refSel) {
    refSel.innerHTML = state.references.length
      ? state.references
          .map(
            (r) =>
              `<option value="${escapeHtml(r.id)}">${escapeHtml(r.name)} [${escapeHtml(r.mode)}]</option>`,
          )
          .join('')
      : `<option value="">（参考资产柜暂无图片）</option>`;
  }
}

function updateOutfitPickerForChar(charId) {
  const outfitSel = document.getElementById('studio-char-outfit-picker');
  if (!outfitSel) return;
  const ch = state.characters.find((c) => c.id === charId);
  if (!ch || !Array.isArray(ch.outfits) || ch.outfits.length === 0) {
    outfitSel.hidden = true;
    outfitSel.innerHTML = '';
    return;
  }
  outfitSel.hidden = false;
  outfitSel.innerHTML =
    `<option value="">默认外观（不切换服装）</option>` +
    ch.outfits.map((o) => `<option value="${escapeHtml(o.id)}">服装：${escapeHtml(o.name)}</option>`).join('');
}

export function addStudioCharacterSlot(initial = {}) {
  const cap = getModelCapability(document.getElementById('studio-nai-model')?.value);
  const maxChars = cap.maxCharacters || 6;
  if (state.studio.characters.length >= maxChars) {
    toast(`当前模型最多支持 ${maxChars} 个角色层。`, 'warn');
    return;
  }
  const idx = state.studio.characters.length;
  const defaultX = state.studio.characters.length === 0 ? 0.35 : Math.min(0.85, 0.35 + idx * 0.3);
  state.studio.characters.push({
    uid: uid(),
    characterId: initial.characterId || '',
    name: initial.name || '',
    outfitId: initial.outfitId || '',
    prompt: initial.prompt || '',
    negative: initial.negative || '',
    center: {
      x: Number.isFinite(Number(initial.center?.x)) ? Number(initial.center.x) : defaultX,
      y: Number.isFinite(Number(initial.center?.y)) ? Number(initial.center.y) : 0.5,
    },
  });
  renderStudioCharacters();
}

function renderStudioCharacters() {
  const container = document.getElementById('studio-char-slots');
  const pad = document.getElementById('studio-coord-pad');
  const countBadge = document.getElementById('cond-count-chars');
  if (!container || !pad) return;

  if (countBadge) countBadge.textContent = String(state.studio.characters.length);

  if (state.studio.characters.length === 0) {
    container.innerHTML = `<p class="help-text">当前未添加手动角色槽。若开启「多角色 JSON 结构化」，LLM 仍可自动规划角色坐标；也可在此预先锁定出场角色与站位。</p>`;
  } else {
    container.innerHTML = state.studio.characters
      .map((slot, index) => {
        const libChar = slot.characterId
          ? state.characters.find((c) => c.id === slot.characterId)
          : null;
        const title = libChar ? `#${index + 1} 库内角色：${libChar.name}` : `#${index + 1} 自定义角色层`;
        const outfitOptions =
          libChar && libChar.outfits?.length
            ? `<select data-char-field="outfitId" data-idx="${index}" style="max-width: 150px;">
                <option value="">默认外观</option>
                ${libChar.outfits
                  .map(
                    (o) =>
                      `<option value="${escapeHtml(o.id)}" ${o.id === slot.outfitId ? 'selected' : ''}>${escapeHtml(o.name)}</option>`,
                  )
                  .join('')}
              </select>`
            : '';
        return `
          <div class="slot-card">
            <div class="panel-head">
              <div class="inline-group">
                <span class="badge">#${index + 1}</span>
                <strong>${escapeHtml(title)}</strong>
                ${outfitOptions}
              </div>
              <div class="inline-group">
                <span class="mono help-text">X:${slot.center.x.toFixed(2)} Y:${slot.center.y.toFixed(2)}</span>
                <button type="button" class="btn btn-sm btn-danger" data-remove-char="${index}">移除</button>
              </div>
            </div>
            <input
              type="text"
              data-char-field="prompt"
              data-idx="${index}"
              value="${escapeHtml(slot.prompt)}"
              placeholder="${libChar ? '补充本张动作/表情 Tags（固定外貌会自动拼入）…' : '1girl, solo_focus, silver_hair, smile…'}"
            />
            <div class="field-row">
              <input
                type="text"
                data-char-field="negative"
                data-idx="${index}"
                value="${escapeHtml(slot.negative)}"
                placeholder="角色局部负面 Tags（可选）"
              />
              <div class="inline-group">
                <input type="number" min="0" max="1" step="0.05" data-char-coord="x" data-idx="${index}" value="${slot.center.x.toFixed(2)}" title="中心 X (0左-1右)" />
                <input type="number" min="0" max="1" step="0.05" data-char-coord="y" data-idx="${index}" value="${slot.center.y.toFixed(2)}" title="中心 Y (0上-1下)" />
              </div>
            </div>
          </div>
        `;
      })
      .join('');
  }

  // 渲染 2D 拖拽圆点
  pad.innerHTML = '';
  state.studio.characters.forEach((slot, index) => {
    const dot = document.createElement('div');
    dot.className = 'coord-dot';
    dot.textContent = String(index + 1);
    dot.style.left = `${slot.center.x * 100}%`;
    dot.style.top = `${slot.center.y * 100}%`;
    dot.title = `#${index + 1} ${slot.name || slot.prompt || '角色'} (${slot.center.x.toFixed(2)}, ${slot.center.y.toFixed(2)})`;

    dot.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      dot.setPointerCapture(e.pointerId);
      const move = (ev) => {
        const rect = pad.getBoundingClientRect();
        const nx = Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width));
        const ny = Math.min(1, Math.max(0, (ev.clientY - rect.top) / rect.height));
        slot.center.x = Math.round(nx * 100) / 100;
        slot.center.y = Math.round(ny * 100) / 100;
        dot.style.left = `${slot.center.x * 100}%`;
        dot.style.top = `${slot.center.y * 100}%`;
      };
      const up = (ev) => {
        dot.releasePointerCapture(ev.pointerId);
        dot.removeEventListener('pointermove', move);
        dot.removeEventListener('pointerup', up);
        renderStudioCharacters();
      };
      dot.addEventListener('pointermove', move);
      dot.addEventListener('pointerup', up);
    });

    pad.appendChild(dot);
  });

  updateGenerateButtonSubtext();
}

/* Conditioning Tab 2: Precise Reference Slots ----------------------------- */

export function addStudioReferenceSlot(item) {
  state.studio.references.push({
    uid: uid(),
    assetId: item.assetId || item.referenceAssetId || '',
    name: item.name || '参考图',
    previewUrl: item.previewUrl || item.imageBase64 || '',
    imageBase64: item.imageBase64 || '',
    mode: item.mode || 'character&style',
    preferSameOutfit: item.preferSameOutfit !== false,
    strength: Number.isFinite(Number(item.strength)) ? Number(item.strength) : 1,
    fidelity: Number.isFinite(Number(item.fidelity)) ? Number(item.fidelity) : 1,
  });
  renderStudioReferences();
}

function renderStudioReferences() {
  const container = document.getElementById('studio-ref-slots');
  if (!container) return;
  const cap = getModelCapability(document.getElementById('studio-nai-model')?.value);
  const isV5 = !String(cap.preciseReferenceMode || '').startsWith('v45');
  const maxStrength = isV5 ? 5 : 1;

  if (state.studio.references.length === 0) {
    container.innerHTML = `<p class="help-text">当前未手动挂载精确参考图。</p>`;
    updateGenerateButtonSubtext();
    return;
  }

  container.innerHTML = state.studio.references
    .map((ref, idx) => {
      const showOutfitToggle = ref.mode === 'character' || ref.mode === 'character&style';
      return `
        <div class="ref-card">
          <img src="${escapeHtml(ref.previewUrl)}" alt="${escapeHtml(ref.name)}" />
          <div style="display: flex; flex-direction: column; gap: 6px; min-width: 0;">
            <div class="inline-group" style="justify-content: space-between;">
              <strong style="font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(ref.name)}</strong>
              <button type="button" class="btn btn-sm btn-danger" data-remove-ref="${idx}">✕</button>
            </div>
            <select data-ref-field="mode" data-idx="${idx}">
              <option value="character&style" ${ref.mode === 'character&style' ? 'selected' : ''}>角色 & 画风</option>
              <option value="character" ${ref.mode === 'character' ? 'selected' : ''}>仅角色 (character)</option>
              <option value="style" ${ref.mode === 'style' ? 'selected' : ''}>仅画风 (style)</option>
              <option value="outfit" ${ref.mode === 'outfit' ? 'selected' : ''} ${!cap.supportsOutfitReference ? 'disabled' : ''}>仅服装 (V5 Outfit)</option>
            </select>
            ${
              showOutfitToggle && isV5
                ? `<label class="check-row" style="font-size: 11.5px;">
                    <input type="checkbox" data-ref-field="preferSameOutfit" data-idx="${idx}" ${ref.preferSameOutfit ? 'checked' : ''} />
                    <span>保留参考图原服装</span>
                  </label>`
                : ''
            }
            <div>
              <div class="field-label" style="font-size: 11px;">
                <span>强度 Strength</span>
                <span class="mono" data-ref-str-label="${idx}">${Number(ref.strength).toFixed(2)}</span>
              </div>
              <input type="range" min="0" max="${maxStrength}" step="0.05" value="${Math.min(maxStrength, ref.strength)}" data-ref-field="strength" data-idx="${idx}" />
            </div>
            ${
              !isV5
                ? `<div>
                    <div class="field-label" style="font-size: 11px;">
                      <span>还原度 Fidelity (V4.5)</span>
                      <span class="mono" data-ref-fid-label="${idx}">${Number(ref.fidelity).toFixed(2)}</span>
                    </div>
                    <input type="range" min="0" max="1" step="0.05" value="${ref.fidelity}" data-ref-field="fidelity" data-idx="${idx}" />
                  </div>`
                : ''
            }
          </div>
        </div>
      `;
    })
    .join('');

  updateGenerateButtonSubtext();
}

/* Conditioning Tab 3: Image2Image ----------------------------------------- */

export async function setStudioImg2ImgSource(sourceUrlOrFile, label = '底图已就绪') {
  const w = Number(document.getElementById('studio-width')?.value) || 832;
  const h = Number(document.getElementById('studio-height')?.value) || 1216;
  const prepped = await prepareImg2ImgCanvas(sourceUrlOrFile, w, h);
  state.studio.img2img = {
    dataUrl: prepped.dataUrl,
    width: prepped.width,
    height: prepped.height,
    label,
  };
  renderStudioImg2Img();
}

function renderStudioImg2Img() {
  const emptyEl = document.getElementById('studio-i2i-empty');
  const cardEl = document.getElementById('studio-i2i-card');
  const previewEl = document.getElementById('studio-i2i-preview');
  const metaEl = document.getElementById('studio-i2i-meta');
  const clearBtn = document.getElementById('btn-clear-i2i');
  const badgeEl = document.getElementById('cond-i2i-badge');

  const i2i = state.studio.img2img;
  if (!i2i) {
    if (emptyEl) emptyEl.hidden = false;
    if (cardEl) cardEl.hidden = true;
    if (clearBtn) clearBtn.hidden = true;
    if (badgeEl) badgeEl.hidden = true;
  } else {
    if (emptyEl) emptyEl.hidden = true;
    if (cardEl) cardEl.hidden = false;
    if (clearBtn) clearBtn.hidden = false;
    if (badgeEl) badgeEl.hidden = false;
    if (previewEl) previewEl.src = i2i.dataUrl;
    if (metaEl) metaEl.textContent = `${i2i.label} (${i2i.width}×${i2i.height})`;
  }
  updateGenerateButtonSubtext();
}

/* Hero Preview & Filmstrip ------------------------------------------------ */

export function renderStudioStage() {
  const items = state.history;
  let hero = items.find((item) => item.id === state.studio.heroItemId) || items[0] || null;
  if (hero) state.studio.heroItemId = hero.id;

  const emptyEl = document.getElementById('hero-empty');
  const imgEl = document.getElementById('hero-preview-img');
  const actionsEl = document.getElementById('hero-overlay-actions');
  const stripEl = document.getElementById('studio-filmstrip');
  const natCard = document.getElementById('studio-hero-natural-card');
  const natBadge = document.getElementById('hero-natural-badge');
  const natText = document.getElementById('hero-natural-text');
  const copyNatBtn = document.getElementById('btn-hero-copy-natural');
  const fillNatBtn = document.getElementById('btn-hero-fill-natural');

  if (!hero) {
    if (emptyEl) emptyEl.hidden = false;
    if (imgEl) imgEl.hidden = true;
    if (actionsEl) actionsEl.hidden = true;
    if (natCard) natCard.hidden = true;
  } else {
    if (emptyEl) emptyEl.hidden = true;
    if (imgEl) {
      imgEl.hidden = false;
      imgEl.src = hero.url;
    }
    if (actionsEl) actionsEl.hidden = false;
    if (natCard && natBadge && natText) {
      const meta = resolveItemNaturalMeta(hero);
      natCard.hidden = false;
      natBadge.className = meta.badgeClass;
      natBadge.textContent = meta.sourceLabel;
      const hasNatural = Boolean(meta.naturalText);
      natText.textContent = hasNatural
        ? meta.naturalText
        : meta.isDirectTags
          ? '该作品采用「跳过 LLM 直出 Tags」方式生成，未记录自然语言描述。'
          : '该作品未记录自然语言输入。';
      natText.classList.toggle('is-empty', !hasNatural);
      if (copyNatBtn) copyNatBtn.disabled = !hasNatural;
      if (fillNatBtn) fillNatBtn.disabled = !meta.refillText;
    }
  }

  if (stripEl) {
    stripEl.innerHTML = items
      .slice(0, 18)
      .map(
        (item) => `
        <button type="button" class="film-thumb ${item.id === state.studio.heroItemId ? 'is-active' : ''}" data-film-id="${escapeHtml(item.id)}" title="${escapeHtml(item.userText || item.prompt)}">
          <img src="${escapeHtml(item.url)}" loading="lazy" alt="${escapeHtml(item.filename)}" />
        </button>
      `,
      )
      .join('');
  }
}

/* Persistent Job Queue Polling & Display ---------------------------------- */

export async function refreshJobsOnce() {
  try {
    const data = await api('GET', '/api/jobs');
    state.jobs = data.jobs || [];
    state.runningJob = data.running || null;
    state.queueLength = data.queueLength || 0;

    const currentActiveIds = new Set(
      state.jobs.filter((j) => j.status === 'running' || j.status === 'queued').map((j) => j.id),
    );

    // 若刚有任务完成，主动刷新历史/记录/漫画
    let finishedAny = false;
    for (const prevId of lastRunningIds) {
      if (!currentActiveIds.has(prevId)) {
        const finished = state.jobs.find((j) => j.id === prevId);
        if (finished?.status === 'done') {
          finishedAny = true;
          if (finished.result?.id) {
            state.studio.heroItemId = finished.result.id;
          }
          toast(`${finished.label || '生成任务'}已完成！`, 'success');
        } else if (finished?.status === 'error') {
          toast(`${finished.label || '任务'}失败：${finished.error?.message || finished.message}`, 'error', 5200);
        }
      }
    }
    lastRunningIds = currentActiveIds;

    renderJobQueuePod();

    if (finishedAny) {
      emit('jobs:completed');
    }

    if (currentActiveIds.size > 0) {
      scheduleJobPoll(850);
    } else if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  } catch {
    // 静默容错，下次手动触发
  }
}

function scheduleJobPoll(ms = 850) {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = setTimeout(() => {
    pollTimer = null;
    void refreshJobsOnce();
  }, ms);
}

function renderJobQueuePod() {
  const listEl = document.getElementById('studio-queue-list');
  const badgeEl = document.getElementById('queue-summary-badge');
  const navCount = document.getElementById('nav-count-jobs');
  const expandQueueBtn = document.getElementById('btn-expand-queue');

  const activeCount = state.jobs.filter((j) => j.status === 'running' || j.status === 'queued').length;
  if (navCount) {
    navCount.hidden = activeCount === 0;
    navCount.textContent = String(activeCount);
  }
  if (expandQueueBtn) {
    expandQueueBtn.textContent = activeCount > 0 ? `队列 (${activeCount})` : '队列';
  }

  if (badgeEl) {
    if (state.runningJob) {
      badgeEl.className = 'badge badge-warn';
      badgeEl.textContent = `运行中 · 排队 ${state.queueLength}`;
    } else {
      badgeEl.className = 'badge';
      badgeEl.textContent = '空闲';
    }
  }

  if (!listEl) return;
  if (state.jobs.length === 0) {
    listEl.innerHTML = `<p class="help-text">当前无运行任务。队列记录会自动保存在本地。</p>`;
    return;
  }

  listEl.innerHTML = state.jobs
    .slice(0, 14)
    .map((job) => {
      const cls =
        job.status === 'running'
          ? 'is-running'
          : job.status === 'interrupted'
            ? 'is-interrupted'
            : job.status === 'error'
              ? 'is-error'
              : '';
      const dotCls =
        job.status === 'running'
          ? 'is-running'
          : job.status === 'done'
            ? 'is-done'
            : job.status === 'interrupted'
              ? 'is-interrupted'
              : job.status === 'error'
                ? 'is-error'
                : '';
      const canCancel = job.status === 'running' || job.status === 'queued';
      return `
        <div class="queue-row ${cls}">
          <div class="queue-row-top">
            <div class="queue-row-title-wrap">
              <span class="queue-dot ${dotCls}" aria-hidden="true"></span>
              <strong style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(job.label)}</strong>
            </div>
            ${
              canCancel
                ? `<button type="button" class="btn btn-sm btn-danger" data-cancel-job="${escapeHtml(job.id)}">取消</button>`
                : `<button type="button" class="btn btn-sm btn-ghost queue-dismiss-btn" data-dismiss-job="${escapeHtml(job.id)}" aria-label="移除记录">✕</button>`
            }
          </div>
          <span class="help-text queue-row-msg">${escapeHtml(job.message || job.status)}</span>
          ${
            job.status === 'running'
              ? `<div class="queue-progress"><span style="width: ${Math.max(6, Math.min(100, job.progress || 10))}%"></span></div>`
              : ''
          }
        </div>
      `;
    })
    .join('');
}

/* Generate Submission ----------------------------------------------------- */

async function submitStudioGeneration() {
  const inputEl = document.getElementById('studio-prompt-input');
  const text = inputEl?.value?.trim() || '';
  const skipLlm = Boolean(document.getElementById('studio-skip-llm')?.checked);

  if (!text && !(skipLlm && state.studio.characters.length > 0)) {
    toast('请先输入自然语言画面描述或 Danbooru Tags。', 'warn');
    inputEl?.focus();
    return;
  }

  const overrides = collectStudioOverrides();
  const cap = getModelCapability(overrides.model);
  const autoBindRef = Boolean(document.getElementById('studio-auto-bind-ref')?.checked);

  const characters = state.studio.characters.map((ch) => ({
    characterId: autoBindRef ? ch.characterId : '',
    name: ch.name,
    outfitId: ch.outfitId,
    prompt: ch.prompt,
    uc: ch.negative,
    center: { ...ch.center },
  }));

  if (!autoBindRef) {
    state.studio.characters.forEach((ch, idx) => {
      if (!ch.characterId) return;
      const lib = state.characters.find((c) => c.id === ch.characterId);
      if (!lib) return;
      const outfit = ch.outfitId ? lib.outfits?.find((o) => o.id === ch.outfitId) : null;
      const base = [lib.gender !== 'other' ? lib.gender : '', lib.danbooruTag, lib.appearance, outfit?.tags]
        .filter(Boolean)
        .join(', ');
      characters[idx].prompt = [base, ch.prompt].filter(Boolean).join(', ');
      characters[idx].uc = [lib.negativeTags, ch.negative].filter(Boolean).join(', ');
    });
  }

  const references = cap.supportsPreciseReference
    ? state.studio.references.map((r) => ({
        assetId: r.assetId || undefined,
        imageBase64: r.assetId ? undefined : r.imageBase64 || r.previewUrl,
        mode: r.mode,
        preferSameOutfit: r.preferSameOutfit,
        strength: r.strength,
        fidelity: r.fidelity,
      }))
    : [];

  let img2img;
  if (state.studio.img2img) {
    img2img = {
      imageBase64: state.studio.img2img.dataUrl,
      strength: Number(document.getElementById('studio-i2i-strength')?.value) || 0.62,
      noise: Number(document.getElementById('studio-i2i-noise')?.value) || 0,
      colorCorrect: Boolean(document.getElementById('studio-i2i-color-correct')?.checked),
    };
  }

  try {
    const albumId = document.getElementById('studio-target-album')?.value || null;
    const forceNewVariant = Boolean(document.getElementById('studio-force-new-variant')?.checked);
    const activeSkills = getActiveSkillIds();
    await api('POST', '/api/jobs', {
      kind: 'generate',
      text,
      albumId,
      skipLlm,
      forceNewVariant,
      skills: !skipLlm && activeSkills.length ? activeSkills : undefined,
      characters: characters.length ? characters : undefined,
      references: references.length ? references : undefined,
      img2img,
      overrides,
    });
    toast('生成任务已加入持久化队列！', 'info', 2200);
    await refreshJobsOnce();
  } catch (error) {
    toast(error.message, 'error');
  }
}

/* Event Wiring ------------------------------------------------------------ */

export function initStudio() {
  // 左侧参数栏与右侧队列舱折叠/展开
  const syncRailState = (collapsed) => {
    document.getElementById('studio-layout')?.classList.toggle('is-rail-collapsed', collapsed);
    const expandBtn = document.getElementById('btn-expand-rail');
    if (expandBtn) expandBtn.hidden = !collapsed;
    const backdrop = document.getElementById('studio-rail-backdrop');
    if (backdrop) backdrop.hidden = collapsed || window.innerWidth > 820;
  };
  document.getElementById('btn-toggle-rail')?.addEventListener('click', () => {
    const layout = document.getElementById('studio-layout');
    syncRailState(!layout?.classList.contains('is-rail-collapsed'));
  });
  document.getElementById('btn-expand-rail')?.addEventListener('click', () => syncRailState(false));
  document.getElementById('studio-rail-backdrop')?.addEventListener('click', () => syncRailState(true));

  const syncQueueState = (collapsed) => {
    document.getElementById('studio-stage-hero')?.classList.toggle('is-queue-collapsed', collapsed);
    const expandBtn = document.getElementById('btn-expand-queue');
    if (expandBtn) expandBtn.hidden = !collapsed;
  };
  document.getElementById('btn-toggle-queue')?.addEventListener('click', () => syncQueueState(true));
  document.getElementById('btn-expand-queue')?.addEventListener('click', () => syncQueueState(false));
  if (window.innerWidth <= 820) {
    syncRailState(true);
    syncQueueState(true);
  }

  document.getElementById('studio-nai-model')?.addEventListener('change', applyModelCapabilityUI);

  document.getElementById('studio-prompt-preset')?.addEventListener('change', async (e) => {
    const id = e.target.value;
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
      document.getElementById('studio-structured-toggle').checked = Boolean(res.structuredOutput);
      emit('state:config');
      toast('已切换编剧提示词预设。', 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  document.getElementById('studio-structured-toggle')?.addEventListener('change', async (e) => {
    try {
      const res = await api('POST', '/api/config', {
        llm: { structuredOutput: e.target.checked },
      });
      state.config = res.config;
      emit('state:config');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  document.getElementById('studio-goto-presets')?.addEventListener('click', () => {
    emit('nav:switch', 'llm-settings');
  });

  document.getElementById('studio-goto-nai-presets')?.addEventListener('click', () => {
    emit('nai:open-with-studio-draft', collectStudioOverrides());
    emit('nav:switch', 'nai-settings');
  });

  document.getElementById('studio-nai-preset')?.addEventListener('change', (e) => {
    const id = e.target.value;
    if (!id) return;
    e.target.dataset.activePresetId = id;
    emit('nai:apply-preset-id', id);
  });

  document.getElementById('studio-size-preset')?.addEventListener('change', (e) => {
    if (e.target.value === 'custom') return;
    const [w, h] = e.target.value.split('x').map(Number);
    if (w && h) {
      document.getElementById('studio-width').value = String(w);
      document.getElementById('studio-height').value = String(h);
    }
  });

  for (const id of ['studio-width', 'studio-height']) {
    document.getElementById(id)?.addEventListener('change', syncSizePresetDropdown);
  }

  document.getElementById('btn-swap-size')?.addEventListener('click', () => {
    const wEl = document.getElementById('studio-width');
    const hEl = document.getElementById('studio-height');
    const tmp = wEl.value;
    wEl.value = hEl.value;
    hEl.value = tmp;
    syncSizePresetDropdown();
  });

  document.getElementById('btn-save-studio-defaults')?.addEventListener('click', async () => {
    try {
      const overrides = collectStudioOverrides();
      const res = await api('POST', '/api/config', { novelai: overrides });
      state.config = res.config;
      emit('state:config');
      toast('已保存当前工坊参数为默认配置。', 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  // Conditioning Tabs 切换
  document.querySelectorAll('[data-cond-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.condTab;
      document.querySelectorAll('[data-cond-tab]').forEach((b) => {
        b.classList.toggle('is-active', b === btn);
      });
      document.getElementById('cond-pane-chars').hidden = target !== 'chars';
      document.getElementById('cond-pane-refs').hidden = target !== 'refs';
      document.getElementById('cond-pane-i2i').hidden = target !== 'i2i';
    });
  });

  document.getElementById('btn-clear-conditioning')?.addEventListener('click', () => {
    state.studio.characters = [];
    state.studio.references = [];
    state.studio.img2img = null;
    renderStudioCharacters();
    renderStudioReferences();
    renderStudioImg2Img();
    toast('已清空附加角色槽、精确参考与底图。');
  });

  // Characters workbench
  document.getElementById('studio-char-picker')?.addEventListener('change', (e) => {
    updateOutfitPickerForChar(e.target.value);
  });

  document.getElementById('btn-add-lib-char')?.addEventListener('click', () => {
    const charId = document.getElementById('studio-char-picker')?.value;
    if (!charId) {
      toast('角色库为空，请先在「角色与参考库」新建角色。', 'warn');
      return;
    }
    const ch = state.characters.find((c) => c.id === charId);
    const outfitId = document.getElementById('studio-char-outfit-picker')?.value || '';
    addStudioCharacterSlot({
      characterId: charId,
      name: ch?.name || '',
      outfitId,
      center: ch?.defaultCenter ? { ...ch.defaultCenter } : undefined,
    });
  });

  document.getElementById('btn-add-manual-char')?.addEventListener('click', () => {
    addStudioCharacterSlot();
  });

  document.getElementById('studio-char-slots')?.addEventListener('input', (e) => {
    const idx = Number(e.target.dataset.idx);
    const slot = state.studio.characters[idx];
    if (!slot) return;
    if (e.target.dataset.charField) {
      slot[e.target.dataset.charField] = e.target.value;
      updateGenerateButtonSubtext();
    } else if (e.target.dataset.charCoord) {
      const axis = e.target.dataset.charCoord;
      const val = Math.min(1, Math.max(0, Number(e.target.value) || 0));
      slot.center[axis] = val;
      renderStudioCharacters();
    }
  });

  document.getElementById('studio-char-slots')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-remove-char]');
    if (!btn) return;
    state.studio.characters.splice(Number(btn.dataset.removeChar), 1);
    renderStudioCharacters();
  });

  // References workbench
  document.getElementById('btn-add-vault-ref')?.addEventListener('click', () => {
    const refId = document.getElementById('studio-ref-vault-picker')?.value;
    const asset = state.references.find((r) => r.id === refId);
    if (!asset) {
      toast('参考资产柜暂无可选图片，请先上传。', 'warn');
      return;
    }
    addStudioReferenceSlot({
      referenceAssetId: asset.id,
      name: asset.name,
      previewUrl: asset.url,
      mode: asset.mode,
      preferSameOutfit: asset.preferSameOutfit,
      strength: asset.defaultStrength ?? 1,
    });
  });

  const studioRefInput = document.getElementById('studio-ref-file-input');
  document.getElementById('btn-upload-studio-ref')?.addEventListener('click', () => {
    studioRefInput?.click();
  });
  studioRefInput?.addEventListener('change', async () => {
    const files = Array.from(studioRefInput.files || []);
    studioRefInput.value = '';
    const modelId = document.getElementById('studio-nai-model')?.value;
    for (const file of files) {
      try {
        const prepped = await prepareReferenceImage(file, modelId);
        addStudioReferenceSlot({
          name: file.name.replace(/\.[^.]+$/, ''),
          previewUrl: prepped.dataUrl,
          imageBase64: prepped.dataUrl,
          mode: 'character&style',
          preferSameOutfit: true,
          strength: 1,
        });
      } catch (error) {
        toast(error.message, 'error');
      }
    }
  });

  document.getElementById('studio-ref-slots')?.addEventListener('input', (e) => {
    const idx = Number(e.target.dataset.idx);
    const slot = state.studio.references[idx];
    if (!slot) return;
    const field = e.target.dataset.refField;
    if (field === 'mode') {
      slot.mode = e.target.value;
      renderStudioReferences();
    } else if (field === 'preferSameOutfit') {
      slot.preferSameOutfit = e.target.checked;
    } else if (field === 'strength') {
      slot.strength = Number(e.target.value);
      const lbl = document.querySelector(`[data-ref-str-label="${idx}"]`);
      if (lbl) lbl.textContent = slot.strength.toFixed(2);
    } else if (field === 'fidelity') {
      slot.fidelity = Number(e.target.value);
      const lbl = document.querySelector(`[data-ref-fid-label="${idx}"]`);
      if (lbl) lbl.textContent = slot.fidelity.toFixed(2);
    }
  });

  document.getElementById('studio-ref-slots')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-remove-ref]');
    if (!btn) return;
    state.studio.references.splice(Number(btn.dataset.removeRef), 1);
    renderStudioReferences();
  });

  // Img2Img workbench
  const i2iFileInput = document.getElementById('studio-i2i-file-input');
  document.getElementById('btn-upload-i2i')?.addEventListener('click', () => i2iFileInput?.click());
  i2iFileInput?.addEventListener('change', async () => {
    const file = i2iFileInput.files?.[0];
    i2iFileInput.value = '';
    if (!file) return;
    try {
      await setStudioImg2ImgSource(file, file.name);
      toast('图生图底图已按当前画幅比例适配就绪。', 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  document.getElementById('btn-pick-recent-i2i')?.addEventListener('click', async () => {
    const hero = state.history.find((h) => h.id === state.studio.heroItemId) || state.history[0];
    if (!hero) {
      toast('当前还没有可用的舞台作品。', 'warn');
      return;
    }
    try {
      await setStudioImg2ImgSource(hero.url, hero.filename);
      toast('已挂载当前舞台作品为底图（可直接切 V5 Full 升维精修）。', 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  document.getElementById('btn-clear-i2i')?.addEventListener('click', () => {
    state.studio.img2img = null;
    renderStudioImg2Img();
  });

  document.getElementById('studio-i2i-strength')?.addEventListener('input', (e) => {
    document.getElementById('studio-i2i-strength-val').textContent = Number(e.target.value).toFixed(2);
  });
  document.getElementById('studio-i2i-noise')?.addEventListener('input', (e) => {
    document.getElementById('studio-i2i-noise-val').textContent = Number(e.target.value).toFixed(2);
  });

  // Hero stage & filmstrip actions
  document.getElementById('studio-filmstrip')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-film-id]');
    if (!btn) return;
    state.studio.heroItemId = btn.dataset.filmId;
    renderStudioStage();
  });

  document.getElementById('hero-preview-img')?.addEventListener('click', () => {
    if (state.studio.heroItemId) emit('lightbox:open', state.studio.heroItemId);
  });
  document.getElementById('btn-hero-lightbox')?.addEventListener('click', () => {
    if (state.studio.heroItemId) emit('lightbox:open', state.studio.heroItemId);
  });
  document.getElementById('btn-hero-to-i2i')?.addEventListener('click', async () => {
    const hero = state.history.find((h) => h.id === state.studio.heroItemId);
    if (!hero) return;
    await setStudioImg2ImgSource(hero.url, hero.filename);
    document.querySelector('[data-cond-tab="i2i"]')?.click();
    toast('已送入图生图槽位！', 'success');
  });
  document.getElementById('btn-hero-to-ref')?.addEventListener('click', async () => {
    if (!state.studio.heroItemId) return;
    try {
      const res = await api('POST', '/api/references', {
        fromHistoryId: state.studio.heroItemId,
        mode: 'character&style',
      });
      state.references = res.items || [];
      emit('state:assets');
      toast('已存入精确参考资产柜！', 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  });
  document.getElementById('btn-hero-rerender')?.addEventListener('click', async () => {
    if (!state.studio.heroItemId) return;
    try {
      await api('POST', '/api/jobs', {
        kind: 'rerender',
        historyId: state.studio.heroItemId,
        seedMode: 'new',
      });
      toast('换种重绘已加入队列。', 'info');
      await refreshJobsOnce();
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  document.getElementById('btn-hero-copy-natural')?.addEventListener('click', async () => {
    const hero = state.history.find((h) => h.id === state.studio.heroItemId);
    const meta = resolveItemNaturalMeta(hero);
    if (!meta.naturalText) return;
    const ok = await copyTextToClipboard(meta.naturalText);
    toast(ok ? '已复制自然语言原词。' : '复制失败，请手动选中复制。', ok ? 'success' : 'warn');
  });

  document.getElementById('btn-hero-fill-natural')?.addEventListener('click', () => {
    const hero = state.history.find((h) => h.id === state.studio.heroItemId);
    const meta = resolveItemNaturalMeta(hero);
    if (!meta.refillText) return;
    emit('studio:reuse-natural', { text: meta.refillText });
  });

  // Queue controls
  document.getElementById('btn-cancel-all-jobs')?.addEventListener('click', async () => {
    try {
      await api('POST', '/api/jobs/cancel-all');
      await refreshJobsOnce();
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  document.getElementById('studio-queue-list')?.addEventListener('click', async (e) => {
    const cancelBtn = e.target.closest('[data-cancel-job]');
    if (cancelBtn) {
      await api('POST', `/api/jobs/${encodeURIComponent(cancelBtn.dataset.cancelJob)}/cancel`).catch((err) =>
        toast(err.message, 'error'),
      );
      await refreshJobsOnce();
      return;
    }
    const dismissBtn = e.target.closest('[data-dismiss-job]');
    if (dismissBtn) {
      await api('DELETE', `/api/jobs/${encodeURIComponent(dismissBtn.dataset.dismissJob)}`).catch((err) =>
        toast(err.message, 'error'),
      );
      await refreshJobsOnce();
    }
  });

  // Composer & keyboard shortcut
  document.getElementById('studio-skill-chips')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-toggle-skill]');
    if (!btn) return;
    const id = btn.dataset.toggleSkill;
    const next = new Set(getActiveSkillIds());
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

  document.getElementById('studio-skip-llm')?.addEventListener('change', (e) => {
    const input = document.getElementById('studio-prompt-input');
    if (input) {
      input.placeholder = e.target.checked
        ? '直接输入 Danbooru 英文 Tags（例如：1girl, silver_hair, rain, neon_lights, cinematic_lighting）… Ctrl + Enter 立即出图'
        : '输入自然语言灵感描述（例如：雨夜霓虹街头，撑透明伞的银发少女回眸，电影级冷暖对比光）… 按 Ctrl + Enter 立即生成';
    }
    syncSkipLlmBarState();
    updateGenerateButtonSubtext();
  });
  document.getElementById('studio-auto-bind-ref')?.addEventListener('change', updateGenerateButtonSubtext);
  document.getElementById('btn-studio-generate')?.addEventListener('click', submitStudioGeneration);
  document.getElementById('studio-prompt-input')?.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      void submitStudioGeneration();
    }
  });

  // Cross-module listeners
  on('jobs:kick', () => void refreshJobsOnce());
  on('state:history', renderStudioStage);
  on('state:albums', syncAlbumDropdowns);
  on('nai:presets-changed', (payload) => syncStudioNaiPresetDropdown(payload?.activeId || ''));
  on('state:assets', () => {
    syncStudioAssetPickers();
    renderStudioCharacters();
    updateGenerateButtonSubtext();
  });

  on('studio:send-character', ({ characterId, outfitId }) => {
    const ch = state.characters.find((c) => c.id === characterId);
    if (!ch) return;
    addStudioCharacterSlot({
      characterId: ch.id,
      name: ch.name,
      outfitId: outfitId || '',
      center: ch.defaultCenter ? { ...ch.defaultCenter } : undefined,
    });
    document.querySelector('[data-cond-tab="chars"]')?.click();
    emit('nav:switch', 'studio');
  });

  on('studio:send-reference', (asset) => {
    addStudioReferenceSlot({
      referenceAssetId: asset.id,
      name: asset.name,
      previewUrl: asset.url,
      mode: asset.mode,
      preferSameOutfit: asset.preferSameOutfit,
      strength: asset.defaultStrength ?? 1,
    });
    document.querySelector('[data-cond-tab="refs"]')?.click();
    emit('nav:switch', 'studio');
  });

  on('studio:send-i2i-item', async (item) => {
    try {
      document.getElementById('studio-width').value = String(item.width || 832);
      document.getElementById('studio-height').value = String(item.height || 1216);
      syncSizePresetDropdown();
      document.getElementById('studio-skip-llm').checked = true;
      document.getElementById('studio-prompt-input').value = item.llmTags || item.prompt || '';
      if (item.negativePrompt) {
        document.getElementById('studio-negative-prompt').value = item.negativePrompt;
      }
      await setStudioImg2ImgSource(item.url, item.filename);
      document.querySelector('[data-cond-tab="i2i"]')?.click();
      emit('nav:switch', 'studio');
      updateGenerateButtonSubtext();
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  on('studio:reuse-natural', ({ text }) => {
    const value = String(text || '').trim();
    if (!value) return;
    const skipEl = document.getElementById('studio-skip-llm');
    if (skipEl) {
      skipEl.checked = false;
      skipEl.dispatchEvent(new Event('change'));
    }
    const input = document.getElementById('studio-prompt-input');
    if (input) {
      input.value = value;
      emit('nav:switch', 'studio');
      setTimeout(() => {
        input.focus();
        input.setSelectionRange(value.length, value.length);
      }, 30);
    } else {
      emit('nav:switch', 'studio');
    }
    toast('已将自然语言原词填入灵感工坊（LLM 编剧模式）。', 'success');
  });

  on('studio:reuse-item', (item) => {
    if (item.model && Array.from(document.getElementById('studio-nai-model').options).some((o) => o.value === item.model)) {
      document.getElementById('studio-nai-model').value = item.model;
    }
    if (item.width) document.getElementById('studio-width').value = String(item.width);
    if (item.height) document.getElementById('studio-height').value = String(item.height);
    if (item.steps) document.getElementById('studio-steps').value = String(item.steps);
    if (item.scale !== undefined) document.getElementById('studio-scale').value = String(item.scale);
    if (item.sampler) document.getElementById('studio-sampler').value = item.sampler;
    if (item.noiseSchedule) document.getElementById('studio-noise-schedule').value = item.noiseSchedule;
    document.getElementById('studio-skip-llm').checked = true;
    document.getElementById('studio-prompt-input').value = item.llmTags || item.prompt || '';
    if (item.negativePrompt) document.getElementById('studio-negative-prompt').value = item.negativePrompt;

    const charList = Array.isArray(item.characters)
      ? item.characters
      : Array.isArray(item.characterPrompts)
        ? item.characterPrompts
        : [];
    if (charList.length) {
      state.studio.characters = charList.map((cp) => ({
        uid: uid(),
        characterId: cp.characterId || '',
        name: cp.name || '',
        outfitId: cp.outfitId || '',
        prompt: cp.prompt || '',
        negative: cp.uc || cp.negative || '',
        center: { x: cp.center?.x ?? 0.5, y: cp.center?.y ?? 0.5 },
      }));
      renderStudioCharacters();
    }
    syncSizePresetDropdown();
    applyModelCapabilityUI();
    emit('nav:switch', 'studio');
  });

  on('studio:apply-png', async ({ rawDataUrl, file, info, asImg2Img }) => {
    if (info.width) document.getElementById('studio-width').value = String(info.width);
    if (info.height) document.getElementById('studio-height').value = String(info.height);
    if (info.steps) document.getElementById('studio-steps').value = String(info.steps);
    if (info.scale !== null && info.scale !== undefined) {
      document.getElementById('studio-scale').value = String(info.scale);
    }
    if (info.sampler) {
      const sel = document.getElementById('studio-sampler');
      if (Array.from(sel.options).some((o) => o.value === info.sampler)) sel.value = info.sampler;
    }
    if (info.model) {
      const mSel = document.getElementById('studio-nai-model');
      if (Array.from(mSel.options).some((o) => o.value === info.model)) mSel.value = info.model;
    }
    document.getElementById('studio-skip-llm').checked = true;
    document.getElementById('studio-prompt-input').value = info.prompt || '';
    if (info.negativePrompt) {
      document.getElementById('studio-negative-prompt').value = info.negativePrompt;
    }
    if (Array.isArray(info.characters) && info.characters.length) {
      state.studio.characters = info.characters.map((c) => ({
        uid: uid(),
        characterId: '',
        name: '',
        outfitId: '',
        prompt: c.prompt || '',
        negative: c.negative || '',
        center: { x: c.center?.x ?? 0.5, y: c.center?.y ?? 0.5 },
      }));
      renderStudioCharacters();
    }
    syncSizePresetDropdown();
    applyModelCapabilityUI();
    if (asImg2Img && rawDataUrl) {
      await setStudioImg2ImgSource(rawDataUrl, file?.name || 'PNG 底图');
      document.querySelector('[data-cond-tab="i2i"]')?.click();
    }
  });

  renderStudioCharacters();
  renderStudioReferences();
  renderStudioImg2Img();
}
