/* ==========================================================================
   NAI Atelier v3.0 — Shared State, Event Bus, HTTP Client & UI Dialogs
   ========================================================================== */

export const state = {
  version: '3.1.0',
  activeTab: 'studio',
  config: null,
  capabilities: {
    models: [],
    ucPresets: [],
    qualityPresets: [],
    directorSizes: [],
    directorBuckets: [],
  },
  promptPresets: {
    presets: [],
    activeId: '',
    structuredOutput: false,
    skills: [],
    activeSkills: [],
  },
  history: [],
  albums: [],
  records: [],
  trash: [],
  promptFavs: [],
  characters: [],
  references: [],
  comics: [],
  activeComicId: '',
  jobs: [],
  runningJob: null,
  queueLength: 0,
  studio: {
    heroItemId: '',
    characters: [],
    references: [],
    img2img: null,
  },
};

/* Event Bus --------------------------------------------------------------- */

const bus = new EventTarget();

export function on(eventName, handler) {
  const listener = (event) => handler(event.detail);
  bus.addEventListener(eventName, listener);
  return () => bus.removeEventListener(eventName, listener);
}

export function emit(eventName, detail = null) {
  bus.dispatchEvent(new CustomEvent(eventName, { detail }));
}

/* HTTP JSON Wrapper ------------------------------------------------------- */

export async function api(method, url, body) {
  const options = {
    method,
    headers: { Accept: 'application/json' },
  };
  if (body !== undefined) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  const res = await fetch(url, options);
  const contentType = res.headers.get('content-type') || '';
  const data = contentType.includes('application/json')
    ? await res.json().catch(() => null)
    : await res.text().catch(() => '');

  if (!res.ok) {
    const message =
      (data && typeof data === 'object' && data.error?.message) ||
      (typeof data === 'string' && data) ||
      `请求失败 (${res.status})`;
    const err = new Error(message);
    err.status = res.status;
    err.code = (data && typeof data === 'object' && data.error?.code) || 'HTTP_ERROR';
    throw err;
  }
  return data;
}

/* Formatting & Escaping Helpers ------------------------------------------- */

const HTML_ESCAPE_MAP = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch]);
}

export function formatTime(input) {
  if (!input) return '';
  const date = new Date(input);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function getModelCapability(modelId) {
  const id = modelId || state.config?.novelai?.model || 'nai-diffusion-5-full';
  return (
    state.capabilities.models.find((m) => m.id === id) ||
    state.capabilities.models[0] || {
      id,
      label: id,
      family: 'v5',
      supportsCharacters: true,
      maxCharacters: 10,
      supportsPreciseReference: true,
      preciseReferenceMode: 'v5-bucket',
      supportsOutfitReference: true,
      supportsImg2Img: true,
    }
  );
}

/* Toast Notifications ----------------------------------------------------- */

export function toast(message, tone = 'info', durationMs = 3600) {
  const stack = document.getElementById('toast-stack');
  if (!stack) return;
  const item = document.createElement('div');
  item.className = 'toast-item';
  item.dataset.tone = tone;
  item.textContent = String(message || '');
  stack.appendChild(item);
  setTimeout(() => {
    item.remove();
  }, durationMs);
}

/* Non-Blocking Custom Confirm & Prompt Dialog ----------------------------- */

export function askDialog({ title = '确认操作', message = '', input = false, initialValue = '' }) {
  return new Promise((resolve) => {
    const modal = document.getElementById('dialog-modal');
    const form = document.getElementById('dialog-modal-form');
    const titleEl = document.getElementById('dialog-modal-title');
    const msgEl = document.getElementById('dialog-modal-message');
    const inputEl = document.getElementById('dialog-modal-input');
    const cancelBtn = document.getElementById('dialog-modal-cancel');

    if (!modal || !form) {
      resolve(input ? initialValue : true);
      return;
    }

    titleEl.textContent = title;
    msgEl.textContent = message;
    inputEl.hidden = !input;
    inputEl.value = initialValue || '';

    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      form.removeEventListener('submit', onSubmit);
      cancelBtn.removeEventListener('click', onCancel);
      modal.removeEventListener('close', onClose);
      if (modal.open) modal.close();
      resolve(result);
    };

    const onSubmit = (e) => {
      e.preventDefault();
      finish(input ? inputEl.value.trim() : true);
    };
    const onCancel = () => finish(input ? null : false);
    const onClose = () => finish(input ? null : false);

    form.addEventListener('submit', onSubmit);
    cancelBtn.addEventListener('click', onCancel);
    modal.addEventListener('close', onClose);

    modal.showModal();
    if (input) {
      setTimeout(() => {
        inputEl.focus();
        inputEl.select();
      }, 20);
    }
  });
}

export function askConfirm(title, message) {
  return askDialog({ title, message, input: false });
}

export function askPrompt(title, message, initialValue = '') {
  return askDialog({ title, message, input: true, initialValue });
}

/* Downloads --------------------------------------------------------------- */

function parseDataUrlParts(dataUrl) {
  const match = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/i.exec(String(dataUrl || ''));
  if (!match) return null;
  return {
    mimeType: match[1] || 'application/octet-stream',
    isBase64: Boolean(match[2]),
    data: match[3] || '',
  };
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('读取文件失败'));
    reader.readAsDataURL(blob);
  });
}

function guessMimeFromFilename(filename) {
  const lower = String(filename || '').toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.zip')) return 'application/zip';
  if (lower.endsWith('.json')) return 'application/json';
  return 'application/octet-stream';
}

export function downloadDataUrl(dataUrl, filename) {
  if (typeof window.AndroidBridge?.saveBase64File === 'function') {
    const parts = parseDataUrlParts(dataUrl);
    if (parts && parts.isBase64) {
      window.AndroidBridge.saveBase64File(
        filename || 'download.png',
        parts.mimeType || guessMimeFromFilename(filename),
        parts.data,
      );
      return;
    }
  }
  const link = document.createElement('a');
  link.href = dataUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

export async function downloadFromApi(url, fallbackFilename) {
  const res = await fetch(url);
  if (!res.ok) {
    const errJson = await res.json().catch(() => null);
    throw new Error(errJson?.error?.message || `下载失败 (${res.status})`);
  }
  const disp = res.headers.get('content-disposition') || '';
  const match = /filename="?([^";]+)"?/i.exec(disp);
  const filename = match ? match[1] : fallbackFilename;
  const blob = await res.blob();
  if (typeof window.AndroidBridge?.saveBase64File === 'function') {
    const dataUrl = await blobToDataUrl(blob);
    const parts = parseDataUrlParts(dataUrl);
    if (parts && parts.isBase64) {
      window.AndroidBridge.saveBase64File(
        filename,
        blob.type || parts.mimeType || guessMimeFromFilename(filename),
        parts.data,
      );
      return;
    }
  }
  const objectUrl = URL.createObjectURL(blob);
  downloadDataUrl(objectUrl, filename);
  setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
}

/* NovelAI Tag Weight Tokenizer & ±0.05 Stepper ---------------------------- */

const NUMERIC_WEIGHT_RE = /^(-?\d+(?:\.\d+)?)::([\s\S]+)::$/;

export function splitPromptTags(prompt) {
  return String(prompt || '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
}

export function parseTagWeight(token) {
  const trimmed = String(token || '').trim();
  const numMatch = NUMERIC_WEIGHT_RE.exec(trimmed);
  if (numMatch) {
    return {
      core: numMatch[2].trim(),
      weight: Math.round(Number(numMatch[1]) * 100) / 100,
    };
  }
  let s = trimmed;
  let braces = 0;
  let brackets = 0;
  while (s.startsWith('{') && s.endsWith('}') && s.length > 2) {
    braces += 1;
    s = s.slice(1, -1).trim();
  }
  while (s.startsWith('[') && s.endsWith(']') && s.length > 2) {
    brackets += 1;
    s = s.slice(1, -1).trim();
  }
  if (braces > 0) {
    return { core: s, weight: Math.round(Math.pow(1.05, braces) * 100) / 100 };
  }
  if (brackets > 0) {
    return { core: s, weight: Math.round(Math.pow(1 / 1.05, brackets) * 100) / 100 };
  }
  return { core: trimmed, weight: 1.0 };
}

export function formatWeightedTag(core, weight) {
  const rounded = Math.max(0.1, Math.min(3.0, Math.round(weight * 100) / 100));
  if (Math.abs(rounded - 1.0) < 0.005) return core;
  return `${Number(rounded.toFixed(2))}::${core}::`;
}

export function adjustPromptTagAtIndex(prompt, index, delta) {
  const tokens = splitPromptTags(prompt);
  if (index < 0 || index >= tokens.length) return prompt;
  const parsed = parseTagWeight(tokens[index]);
  tokens[index] = formatWeightedTag(parsed.core, parsed.weight + delta);
  return tokens.join(', ');
}

/* Natural Language Input Extraction & Clipboard Helpers ------------------- */

export function resolveItemNaturalMeta(item) {
  if (!item) {
    return {
      displayTitle: '作品详情',
      naturalText: '',
      refillText: '',
      sourceLabel: '外部导入',
      badgeClass: 'badge',
      isDirectTags: false,
    };
  }

  const record = item.recordId
    ? state.records.find((r) => r.id === item.recordId) || null
    : null;
  const variant =
    record && item.variantId
      ? (record.variants || []).find((v) => v.id === item.variantId) || null
      : null;
  const comic = item.comicId
    ? state.comics.find((c) => c.id === item.comicId) || null
    : null;

  const isDirectTags =
    item.llmProvider === 'direct' || item.llmModel === 'direct-tags';
  const rawUserText = isDirectTags
    ? ''
    : String(item.userText || record?.userText || '').trim();
  const comicSynopsis = String(comic?.synopsis || '').trim();

  let naturalText = rawUserText;
  let refillText = rawUserText;
  let sourceLabel = '自然语言原词';
  let badgeClass = 'badge badge-primary';

  if (isDirectTags) {
    naturalText = '';
    refillText = '';
    sourceLabel = '直出 Tags（跳过 LLM）';
    badgeClass = 'badge';
  } else if (item.comicId && !item.panelId) {
    sourceLabel = '漫画剧情梗概';
    if (!naturalText && comicSynopsis) {
      naturalText = comicSynopsis;
      refillText = comicSynopsis;
    }
  } else if (item.comicId && item.panelId) {
    if (comicSynopsis && !rawUserText.includes(comicSynopsis)) {
      naturalText = rawUserText
        ? `${rawUserText}\n\n【整话剧情梗概】\n${comicSynopsis}`
        : comicSynopsis;
      sourceLabel = '分镜描述与梗概';
    } else if (!rawUserText && comicSynopsis) {
      naturalText = comicSynopsis;
      refillText = comicSynopsis;
      sourceLabel = '漫画剧情梗概';
    }
  } else if (!naturalText) {
    sourceLabel = '无自然语言记录';
    badgeClass = 'badge';
  }

  const displayTitle =
    String(variant?.title || '').trim() ||
    String(comic?.title || '').trim() ||
    (rawUserText ? rawUserText.replace(/\s+/g, ' ').slice(0, 26) : '') ||
    item.filename ||
    '作品详情';

  return {
    displayTitle,
    naturalText,
    refillText,
    sourceLabel,
    badgeClass,
    isDirectTags,
  };
}

export async function copyTextToClipboard(text) {
  const value = String(text ?? '');
  if (!value) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // fall through to textarea fallback
  }
  const ta = document.createElement('textarea');
  ta.value = value;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.left = '-9999px';
  ta.style.top = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}
