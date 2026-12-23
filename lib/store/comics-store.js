'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const { normalizeCharacters, normalizeDimension } = require('./config-store');
const {
  AppError,
  clone,
  isPlainObject,
  asString,
  clampNumber,
  clampInt,
  nowIso,
  readJsonFile,
  atomicWriteJson,
} = require('./fs-utils');

/**
 * 分镜与三合一漫画工程存储（data/comics.json，v3.0）。
 *
 * 支持四种载体：
 * - webtoon    手机竖屏彩漫（条漫纵向长卷）
 * - 4koma      四格小剧场（起承转合）
 * - manga      黑白日漫分格页（B5 单页网格模板 + 右起阅读 + 竖排/横排气泡）
 * - storyboard 自由插画分镜
 */

const MAX_COMICS = 100;
const MAX_PANELS_PER_COMIC = 24;
const MAX_DIALOGUES_PER_PANEL = 10;

const COMIC_FORMATS = new Set(['webtoon', '4koma', 'manga', 'storyboard']);
const DIALOGUE_KINDS = new Set(['speech', 'thought', 'narration', 'shout']);
const PANEL_ASPECTS = {
  portrait: { width: 832, height: 1216 },
  landscape: { width: 1216, height: 832 },
  square: { width: 1024, height: 1024 },
  wide: { width: 1344, height: 768 },
  tall: { width: 768, height: 1344 },
};

const FORMAT_DEFAULTS = {
  webtoon: {
    readingDirection: 'ltr',
    styleTags: 'full color, webtoon, clean shading, dramatic lighting',
    templateId: 'webtoon-flow',
    pageWidth: 880,
    pageGap: 48,
    borderWidth: 2,
    bgColor: '#ffffff',
    verticalText: false,
  },
  '4koma': {
    readingDirection: 'ltr',
    styleTags: 'clean lineart, anime cel shading, expressive face',
    templateId: '4koma-classic',
    pageWidth: 920,
    pageGap: 22,
    borderWidth: 4,
    bgColor: '#ffffff',
    verticalText: false,
  },
  manga: {
    readingDirection: 'rtl',
    styleTags: 'monochrome, greyscale, manga, clean lineart, screentones, high contrast',
    templateId: 'manga-4-classic',
    pageWidth: 1400,
    pageGap: 20,
    borderWidth: 4,
    bgColor: '#ffffff',
    verticalText: true,
  },
  storyboard: {
    readingDirection: 'ltr',
    styleTags: '',
    templateId: 'webtoon-flow',
    pageWidth: 1200,
    pageGap: 28,
    borderWidth: 2,
    bgColor: '#181825',
    verticalText: false,
  },
};

function normalizeDialogue(raw, index = 0, defaultVertical = false) {
  if (!isPlainObject(raw)) return null;
  const text = asString(raw.text, '').trim().slice(0, 400);
  if (!text) return null;
  const kind = DIALOGUE_KINDS.has(raw.kind) ? raw.kind : 'speech';
  const defaultX = clampNumber(0.24 + (index % 2) * 0.52, 0.5, 0.08, 0.92);
  const defaultY = clampNumber(0.18 + index * 0.16, 0.2, 0.08, 0.88);
  const x = Math.round(clampNumber(raw.x, defaultX, 0.04, 0.96) * 1000) / 1000;
  const y = Math.round(clampNumber(raw.y, defaultY, 0.04, 0.96) * 1000) / 1000;

  return {
    id: asString(raw.id, '').trim().slice(0, 80) || `dlg-${crypto.randomUUID()}`,
    speaker: asString(raw.speaker, '').trim().slice(0, 40),
    text,
    kind,
    vertical: typeof raw.vertical === 'boolean' ? raw.vertical : Boolean(defaultVertical),
    x,
    y,
    tailX: Math.round(clampNumber(raw.tailX, x, 0.02, 0.98) * 1000) / 1000,
    tailY: Math.round(clampNumber(raw.tailY, Math.min(0.92, y + 0.18), 0.02, 0.98) * 1000) / 1000,
    fontSize: clampInt(raw.fontSize, 24, 12, 64),
  };
}

function normalizePanel(raw, index = 0, format = 'webtoon') {
  if (!isPlainObject(raw)) return null;
  const aspectKey = PANEL_ASPECTS[raw.aspect]
    ? raw.aspect
    : format === '4koma'
      ? 'landscape'
      : 'portrait';
  const presetDims = PANEL_ASPECTS[aspectKey];
  const width = normalizeDimension(raw.width, presetDims.width);
  const height = normalizeDimension(raw.height, presetDims.height);
  const defaultVertical = FORMAT_DEFAULTS[format]?.verticalText || false;

  const dialogues = (Array.isArray(raw.dialogues) ? raw.dialogues : [])
    .map((entry, idx) => normalizeDialogue(entry, idx, defaultVertical))
    .filter(Boolean)
    .slice(0, MAX_DIALOGUES_PER_PANEL);

  const candidateImageIds = [
    ...new Set(
      (Array.isArray(raw.candidateImageIds) ? raw.candidateImageIds : [])
        .map((id) => asString(id, '').trim().slice(0, 80))
        .filter(Boolean),
    ),
  ].slice(0, 30);

  const rawSelected = asString(raw.selectedImageId, '').trim().slice(0, 80);
  const selectedImageId =
    rawSelected && candidateImageIds.includes(rawSelected)
      ? rawSelected
      : candidateImageIds[0] || rawSelected || '';
  if (selectedImageId && !candidateImageIds.includes(selectedImageId)) {
    candidateImageIds.unshift(selectedImageId);
  }

  const vp = isPlainObject(raw.viewport) ? raw.viewport : {};
  return {
    id: asString(raw.id, '').trim().slice(0, 80) || `panel-${crypto.randomUUID()}`,
    index: index + 1,
    captionTitle: asString(raw.captionTitle ?? raw.title, '').trim().slice(0, 80) || `第 ${index + 1} 格`,
    shot: asString(raw.shot, '').trim().slice(0, 60),
    aspect: aspectKey,
    width,
    height,
    scene: asString(raw.scene, '').trim().slice(0, 6_000),
    negative: asString(raw.negative, '').trim().slice(0, 3_000),
    characters: normalizeCharacters(raw.characters),
    dialogues,
    candidateImageIds,
    selectedImageId,
    viewport: {
      scale: Math.round(clampNumber(vp.scale, 1, 0.5, 3) * 1000) / 1000,
      offsetX: Math.round(clampNumber(vp.offsetX, 0, -1, 1) * 1000) / 1000,
      offsetY: Math.round(clampNumber(vp.offsetY, 0, -1, 1) * 1000) / 1000,
    },
  };
}

function normalizeComic(raw) {
  if (!isPlainObject(raw)) return null;
  const format = COMIC_FORMATS.has(raw.format) ? raw.format : 'webtoon';
  const defaults = FORMAT_DEFAULTS[format];
  const title = asString(raw.title, '').trim().slice(0, 80) || '未命名漫画工程';

  const panels = (Array.isArray(raw.panels) ? raw.panels : [])
    .map((panel, idx) => normalizePanel(panel, idx, format))
    .filter(Boolean)
    .slice(0, MAX_PANELS_PER_COMIC);

  const layoutRaw = isPlainObject(raw.layout) ? raw.layout : {};
  const created = new Date(asString(raw.createdAt, ''));
  const updated = new Date(asString(raw.updatedAt, ''));
  const createdAt = Number.isNaN(created.getTime()) ? nowIso() : created.toISOString();

  return {
    id: asString(raw.id, '').trim().slice(0, 80) || `comic-${crypto.randomUUID()}`,
    title,
    format,
    readingDirection:
      raw.readingDirection === 'rtl' || raw.readingDirection === 'ltr'
        ? raw.readingDirection
        : defaults.readingDirection,
    synopsis: asString(raw.synopsis, '').slice(0, 8_000),
    sceneAnchor: asString(raw.sceneAnchor, '').trim().slice(0, 2_000),
    styleTags:
      typeof raw.styleTags === 'string' ? raw.styleTags.trim().slice(0, 2_000) : defaults.styleTags,
    styleReferenceAssetId: asString(raw.styleReferenceAssetId, '').trim().slice(0, 80),
    castCharacterIds: [
      ...new Set(
        (Array.isArray(raw.castCharacterIds) ? raw.castCharacterIds : [])
          .map((id) => asString(id, '').trim().slice(0, 80))
          .filter(Boolean),
      ),
    ].slice(0, 12),
    layout: {
      templateId: asString(layoutRaw.templateId, defaults.templateId).trim().slice(0, 60) || defaults.templateId,
      pageWidth: clampInt(layoutRaw.pageWidth, defaults.pageWidth, 480, 2400),
      pageGap: clampInt(layoutRaw.pageGap, defaults.pageGap, 0, 240),
      borderWidth: clampInt(layoutRaw.borderWidth, defaults.borderWidth, 0, 16),
      bgColor: /^#[0-9a-f]{3,8}$/i.test(asString(layoutRaw.bgColor, ''))
        ? asString(layoutRaw.bgColor)
        : defaults.bgColor,
    },
    panels,
    exportedImageIds: [
      ...new Set(
        (Array.isArray(raw.exportedImageIds) ? raw.exportedImageIds : [])
          .map((id) => asString(id, '').trim().slice(0, 80))
          .filter(Boolean),
      ),
    ].slice(0, 30),
    createdAt,
    updatedAt: Number.isNaN(updated.getTime()) ? createdAt : updated.toISOString(),
  };
}

function createComicsStore({ dataDir, queueWrite }) {
  const comicsFile = path.join(dataDir, 'comics.json');
  let comics = [];

  async function persist() {
    const snapshot = { version: 1, comics: clone(comics) };
    await queueWrite(() => atomicWriteJson(comicsFile, snapshot));
  }

  async function init() {
    const raw = await readJsonFile(comicsFile, { comics: [] });
    const rows = Array.isArray(raw) ? raw : Array.isArray(raw?.comics) ? raw.comics : [];
    const seen = new Set();
    comics = [];
    for (const row of rows) {
      const item = normalizeComic(row);
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      comics.push(item);
      if (comics.length >= MAX_COMICS) break;
    }
  }

  function list() {
    return clone(comics);
  }

  function find(id) {
    const item = comics.find((entry) => entry.id === id);
    return item ? clone(item) : null;
  }

  async function save(rawBody) {
    if (!isPlainObject(rawBody)) {
      throw new AppError('漫画工程格式无效。', 400, 'COMIC_INVALID');
    }
    const id = asString(rawBody.id, '').trim().slice(0, 80);
    const existingIndex = id ? comics.findIndex((item) => item.id === id) : -1;
    if (existingIndex < 0 && comics.length >= MAX_COMICS) {
      throw new AppError(`漫画工程数量已达上限（${MAX_COMICS} 个）。`, 409, 'COMIC_LIMIT');
    }

    const existing = existingIndex >= 0 ? comics[existingIndex] : null;
    const normalized = normalizeComic({
      ...(existing || {}),
      ...rawBody,
      id: existing ? existing.id : `comic-${crypto.randomUUID()}`,
      createdAt: existing ? existing.createdAt : nowIso(),
      updatedAt: nowIso(),
    });
    if (!normalized) {
      throw new AppError('无法保存漫画工程。', 400, 'COMIC_INVALID');
    }

    if (existingIndex >= 0) comics[existingIndex] = normalized;
    else comics.unshift(normalized);

    await persist();
    return clone(normalized);
  }

  async function updatePanel(comicId, panelId, patch) {
    const index = comics.findIndex((entry) => entry.id === comicId);
    if (index < 0) throw new AppError('没有找到该漫画工程。', 404, 'COMIC_NOT_FOUND');
    const comic = comics[index];
    const pIndex = comic.panels.findIndex((panel) => panel.id === panelId);
    if (pIndex < 0) throw new AppError('没有找到该分镜格。', 404, 'PANEL_NOT_FOUND');

    const updatedPanel = normalizePanel(
      { ...comic.panels[pIndex], ...(isPlainObject(patch) ? patch : {}), id: panelId },
      pIndex,
      comic.format,
    );
    comic.panels[pIndex] = updatedPanel;
    comic.updatedAt = nowIso();
    await persist();
    return { comic: clone(comic), panel: clone(updatedPanel) };
  }

  async function attachPanelImage(comicId, panelId, historyId) {
    const index = comics.findIndex((entry) => entry.id === comicId);
    if (index < 0) return null;
    const comic = comics[index];
    const panel = comic.panels.find((entry) => entry.id === panelId);
    if (!panel) return null;

    if (!panel.candidateImageIds.includes(historyId)) {
      panel.candidateImageIds.unshift(historyId);
    }
    panel.selectedImageId = historyId;
    comic.updatedAt = nowIso();
    await persist();
    return clone(comic);
  }

  async function attachExportedImage(comicId, historyId) {
    const comic = comics.find((entry) => entry.id === comicId);
    if (!comic) return null;
    if (!comic.exportedImageIds.includes(historyId)) {
      comic.exportedImageIds.unshift(historyId);
    }
    comic.updatedAt = nowIso();
    await persist();
    return clone(comic);
  }

  async function remove(id) {
    const index = comics.findIndex((entry) => entry.id === id);
    if (index < 0) throw new AppError('没有找到该漫画工程。', 404, 'COMIC_NOT_FOUND');
    const [removed] = comics.splice(index, 1);
    await persist();
    return clone(removed);
  }

  return {
    init,
    list,
    find,
    save,
    updatePanel,
    attachPanelImage,
    attachExportedImage,
    remove,
  };
}

module.exports = {
  MAX_COMICS,
  MAX_PANELS_PER_COMIC,
  COMIC_FORMATS,
  PANEL_ASPECTS,
  FORMAT_DEFAULTS,
  normalizeDialogue,
  normalizePanel,
  normalizeComic,
  createComicsStore,
};
