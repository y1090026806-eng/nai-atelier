/* ==========================================================================
   NAI Atelier v3.0 — Browser <canvas> Preprocessing & PNG Metadata Inspector
   ========================================================================== */

import { state, api, emit, toast, getModelCapability } from './api.js?v=3.0.1-3';

export function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('读取本地图片失败。'));
    reader.readAsDataURL(file);
  });
}

export function loadImageElement(source) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('图片解码失败，请确认文件为有效图像格式。'));

    if (source instanceof Blob) {
      const objectUrl = URL.createObjectURL(source);
      const origOnload = img.onload;
      img.onload = (e) => {
        URL.revokeObjectURL(objectUrl);
        origOnload(e);
      };
      img.onerror = () => {
        URL.revokeObjectURL(objectUrl);
        reject(new Error('图片解码失败。'));
      };
      img.src = objectUrl;
    } else {
      img.src = String(source);
    }
  });
}

/** 从 V5 97 个 1MP 64 对齐桶中挑选与原图长宽比最接近的目标尺寸。 */
function pickClosestBucket(srcW, srcH, buckets) {
  const list =
    Array.isArray(buckets) && buckets.length
      ? buckets
      : [
          { width: 832, height: 1216 },
          { width: 1216, height: 832 },
          { width: 1024, height: 1024 },
        ];
  const srcRatio = srcW / Math.max(1, srcH);
  let best = list[0];
  let bestDiff = Infinity;
  for (const b of list) {
    const ratio = b.width / b.height;
    const diff = Math.abs(Math.log(srcRatio / ratio));
    if (diff < bestDiff) {
      bestDiff = diff;
      best = b;
    }
  }
  return best;
}

/** 从 V4.5 3 种官方画布 (1024x1536, 1536x1024, 1472x1472) 挑选最匹配尺寸。 */
function pickV45DirectorCanvas(srcW, srcH, directorSizes) {
  const ratio = srcW / Math.max(1, srcH);
  const sizes =
    Array.isArray(directorSizes) && directorSizes.length
      ? directorSizes
      : [
          { width: 1024, height: 1536 },
          { width: 1536, height: 1024 },
          { width: 1472, height: 1472 },
        ];
  if (ratio > 1.15) return sizes.find((s) => s.width > s.height) || { width: 1536, height: 1024 };
  if (ratio < 0.87) return sizes.find((s) => s.height > s.width) || { width: 1024, height: 1536 };
  return sizes.find((s) => s.width === s.height) || { width: 1472, height: 1472 };
}

/**
 * 按 NovelAI 官方规范在浏览器端零依赖完成 Precise Reference 图像预处理：
 * - V5：居中等比裁切（Center-Crop）至最接近的 97 个 1MP 64 对齐桶；
 * - V4.5：等比缩放并居中贴合在纯黑信箱画布（1024x1536 / 1536x1024 / 1472x1472）。
 */
export async function prepareReferenceImage(fileOrUrl, modelId) {
  const img = await loadImageElement(fileOrUrl);
  const sw = img.naturalWidth || img.width;
  const sh = img.naturalHeight || img.height;
  const cap = getModelCapability(modelId);
  const mode = String(cap.preciseReferenceMode || '').startsWith('v45') ? 'v45' : 'v5';

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');

  if (mode === 'v45') {
    const target = pickV45DirectorCanvas(sw, sh, state.capabilities.directorSizes);
    canvas.width = target.width;
    canvas.height = target.height;
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    const scale = Math.min(canvas.width / sw, canvas.height / sh);
    const dw = Math.round(sw * scale);
    const dh = Math.round(sh * scale);
    const dx = Math.floor((canvas.width - dw) / 2);
    const dy = Math.floor((canvas.height - dh) / 2);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, dx, dy, dw, dh);
  } else {
    const bucket = pickClosestBucket(sw, sh, state.capabilities.directorBuckets);
    canvas.width = bucket.width;
    canvas.height = bucket.height;

    const scale = Math.max(canvas.width / sw, canvas.height / sh);
    const cw = canvas.width / scale;
    const ch = canvas.height / scale;
    const sx = Math.max(0, (sw - cw) / 2);
    const sy = Math.max(0, (sh - ch) / 2);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, sx, sy, cw, ch, 0, 0, canvas.width, canvas.height);
  }

  const dataUrl = canvas.toDataURL('image/png');
  return {
    dataUrl,
    width: canvas.width,
    height: canvas.height,
    prepMode: mode,
  };
}

/**
 * 为 Image2Image 预处理底图：按目标生成宽高居中裁切适配，防止拉伸变形。
 */
export async function prepareImg2ImgCanvas(fileOrUrl, targetWidth = 832, targetHeight = 1216) {
  const img = await loadImageElement(fileOrUrl);
  const sw = img.naturalWidth || img.width;
  const sh = img.naturalHeight || img.height;
  const tw = Math.max(64, Math.round(Number(targetWidth) / 64) * 64 || 832);
  const th = Math.max(64, Math.round(Number(targetHeight) / 64) * 64 || 1216);

  const canvas = document.createElement('canvas');
  canvas.width = tw;
  canvas.height = th;
  const ctx = canvas.getContext('2d');

  const scale = Math.max(tw / sw, th / sh);
  const cw = tw / scale;
  const ch = th / scale;
  const sx = Math.max(0, (sw - cw) / 2);
  const sy = Math.max(0, (sh - ch) / 2);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, sx, sy, cw, ch, 0, 0, tw, th);

  const dataUrl = canvas.toDataURL('image/png');
  return {
    dataUrl,
    width: tw,
    height: th,
  };
}

/* External PNG Metadata Inspector Modal ----------------------------------- */

let currentInspected = null; // { rawDataUrl, file, info }

export async function inspectExternalPngFile(file) {
  if (!file) return;
  const rawDataUrl = await fileToDataUrl(file);
  try {
    const { info } = await api('POST', '/api/png/inspect', { imageBase64: rawDataUrl });
    currentInspected = { rawDataUrl, file, info };
    openPngInspectModal(rawDataUrl, info);
  } catch (error) {
    toast(error.message || '未能从该图片解析到元数据。', 'warn');
  }
}

function openPngInspectModal(dataUrl, info) {
  const modal = document.getElementById('png-inspect-modal');
  if (!modal) return;
  document.getElementById('png-inspect-preview').src = dataUrl;
  document.getElementById('png-inspect-positive').value = info.prompt || '';
  document.getElementById('png-inspect-negative').value = info.negativePrompt || '';

  const badges = [];
  if (info.source) badges.push(`来源: ${info.source}`);
  if (info.model) badges.push(`模型: ${info.model}`);
  if (info.width && info.height) badges.push(`${info.width}×${info.height}`);
  if (info.steps) badges.push(`Steps: ${info.steps}`);
  if (info.scale !== null && info.scale !== undefined) badges.push(`Scale: ${info.scale}`);
  if (info.sampler) badges.push(info.sampler);
  if (info.seed !== null && info.seed !== undefined) badges.push(`Seed: ${info.seed}`);

  const badgeWrap = document.getElementById('png-inspect-badges');
  badgeWrap.innerHTML = '';
  for (const text of badges) {
    const span = document.createElement('span');
    span.className = 'badge';
    span.textContent = text;
    badgeWrap.appendChild(span);
  }

  const charBox = document.getElementById('png-inspect-chars');
  if (Array.isArray(info.characters) && info.characters.length > 0) {
    charBox.textContent = `包含 ${info.characters.length} 个独立角色提示词层：${info.characters
      .map((c, idx) => `#${idx + 1} (${c.center?.x ?? 0.5}, ${c.center?.y ?? 0.5}) ${c.prompt}`)
      .join(' | ')}`;
  } else {
    charBox.textContent = '未包含独立角色提示词层。';
  }

  modal.showModal();
}

export function initPngInspectorBindings() {
  const fileInput = document.getElementById('global-png-input');
  const openBtn = document.getElementById('btn-open-png-inspect');
  const pickAnotherBtn = document.getElementById('btn-png-pick-another');
  const modal = document.getElementById('png-inspect-modal');

  openBtn?.addEventListener('click', () => fileInput?.click());
  pickAnotherBtn?.addEventListener('click', () => fileInput?.click());

  fileInput?.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (file) await inspectExternalPngFile(file);
  });

  document.getElementById('btn-png-apply-params')?.addEventListener('click', () => {
    if (!currentInspected) return;
    emit('studio:apply-png', { ...currentInspected, asImg2Img: false });
    modal?.close();
    emit('nav:switch', 'studio');
    toast('已将 PNG 参数与提示词带入灵感工坊（自动开启直出 Tag 模式）。', 'success');
  });

  document.getElementById('btn-png-apply-i2i')?.addEventListener('click', () => {
    if (!currentInspected) return;
    emit('studio:apply-png', { ...currentInspected, asImg2Img: true });
    modal?.close();
    emit('nav:switch', 'studio');
    toast('已带入 PNG 参数并挂载为图生图底图。', 'success');
  });

  document.getElementById('btn-png-to-vault')?.addEventListener('click', async () => {
    if (!currentInspected) return;
    try {
      const prepped = await prepareReferenceImage(currentInspected.rawDataUrl);
      const res = await api('POST', '/api/references', {
        name: currentInspected.file?.name?.replace(/\.[^.]+$/, '') || '外部 PNG 参考',
        mode: 'character&style',
        preferSameOutfit: true,
        defaultStrength: 1,
        width: prepped.width,
        height: prepped.height,
        imageBase64: prepped.dataUrl,
      });
      state.references = res.items || [];
      emit('state:assets');
      toast('已预处理并存入精确参考资产柜。', 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  // 全局窗口拖放 PNG 自动解析
  window.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types?.includes('Files')) {
      e.preventDefault();
    }
  });

  window.addEventListener('drop', async (e) => {
    const file = e.dataTransfer?.files?.[0];
    if (!file || !file.type.startsWith('image/')) return;
    e.preventDefault();
    await inspectExternalPngFile(file);
  });
}
