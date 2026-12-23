'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
const crypto = require('node:crypto');
const express = require('express');
const axios = require('axios');
const AdmZip = require('adm-zip');

const { SNAPSHOT_VERSION, mergeSnapshots, sha256Hex } = require('../sync-merge');
const { normalizeUcPreset, normalizeQualityPreset } = require('../nai/capabilities');
const { promptTags } = require('../prompts/tags');
const {
  embedPngMetadata,
  sidecarNameForFilename,
  sidecarPathForImage,
  buildMetadataSnapshot,
} = require('../png-metadata');
const { normalizeCharacters, normalizeConfig } = require('./config-store');
const {
  AppError,
  clone,
  isPlainObject,
  asString,
  clampNumber,
  clampInt,
  nowIso,
  fileExists,
  readJsonFile,
  atomicWriteJson,
} = require('./fs-utils');

/**
 * 画廊资产、创作记录、画册、回收站、提示词库、元数据归档与局域网双向同步存储层（v3.0）。
 *
 * 100% 无损兼容 1.x / 2.0 的全部本地数据文件与双机同步协议（SNAPSHOT_VERSION = 1）。
 */

const MAX_HISTORY = 200;
const MAX_INPUT_CHARS = 4_000;
const MAX_RECORDS = 1_000;
const MAX_VARIANTS_PER_RECORD = 30;
const MAX_RECORD_TITLE = 80;
const MAX_ALBUMS = 60;
const MAX_ALBUM_NAME = 40;
const MAX_RERENDER_PROMPT = 30_000;
const MAX_TRASH = 300;
const MAX_PROMPTS = 100;
const MAX_PROMPT_NAME = 60;
const MAX_BATCH_IDS = 200;
const DIAGNOSTIC_LIMIT = 30;

const SYNC_SNAPSHOT_LIMIT = 8 * 1024 * 1024;
const SYNC_FILE_LIMIT = 64 * 1024 * 1024;
const SYNC_MAX_FILES_PER_ROUND = 300;
const SYNC_BACKUP_KEEP = 5;
const MAX_SYNC_STATE_ENTRIES = 2_000;

const OUTPUT_FILENAME_RE = /^nai-\d{8}-\d{6}-[a-f0-9]{6}\.(png|jpe?g|webp)$/i;
const ALBUM_ID_RE = /^[a-z0-9][a-z0-9_-]{7,79}$/i;
const TRASH_RECORD_ID_RE = /^[a-z0-9][a-z0-9_-]{7,79}$/i;

function cleanRecordTitle(value) {
  return asString(value, '')
    .replace(/\r?\n/g, ' ')
    .replace(/^["'`“”]+|["'`“”]+$/g, '')
    .replace(/^(?:TITLE|Title|标题)\s*[:：]\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_RECORD_TITLE);
}

function fallbackRecordTitle(userText, tags = '') {
  const text = asString(userText, '').replace(/\s+/g, ' ').trim();
  if (text) {
    return (
      text
        .slice(0, 40)
        .replace(/[，。！？,!?；;：:、\s]+$/g, '')
        .trim() || '未命名记录'
    );
  }
  const firstTags = promptTags(tags).slice(0, 3).join(', ');
  return firstTags.slice(0, 40) || '旧作品';
}

function makeOutputFilename(extension = 'png') {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `nai-${date}-${time}-${crypto.randomBytes(3).toString('hex')}.${extension}`;
}

function buildImageUrl(relativePath) {
  return `/outputs/${relativePath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')}`;
}

function normalizeRelativePath(value, filename) {
  const raw = asString(value, '').trim().replace(/\\/g, '/');
  if (!raw || raw.startsWith('/')) return '';
  const segments = raw.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return '';
  if (segments[segments.length - 1] !== filename) return '';
  if (segments.length === 1) return filename;
  if (segments.length === 3 && segments[0] === 'albums' && ALBUM_ID_RE.test(segments[1])) {
    return raw;
  }
  return '';
}

function relativePathForAlbum(albumId, filename) {
  return albumId ? `albums/${albumId}/${filename}` : filename;
}

function historyItemAlbumId(relativePath) {
  const segments = asString(relativePath, '').split('/');
  return segments.length === 3 && segments[0] === 'albums' ? segments[1] : null;
}

function normalizeAlbumName(value) {
  return asString(value, '').replace(/\s+/g, ' ').trim().slice(0, MAX_ALBUM_NAME);
}

function normalizeAlbumRecord(raw) {
  if (!isPlainObject(raw)) return null;
  const name = normalizeAlbumName(raw.name);
  if (!name) return null;
  const id = asString(raw.id, '').trim().slice(0, 80);
  if (!ALBUM_ID_RE.test(id)) return null;
  const createdAt = new Date(asString(raw.createdAt, ''));
  const updatedAt = new Date(asString(raw.updatedAt, ''));
  const createdAtIso = Number.isNaN(createdAt.getTime()) ? nowIso() : createdAt.toISOString();
  return {
    id,
    name,
    createdAt: createdAtIso,
    updatedAt: Number.isNaN(updatedAt.getTime()) ? createdAtIso : updatedAt.toISOString(),
    coverId: asString(raw.coverId, '').trim().slice(0, 80),
  };
}

function normalizeAlbumList(raw) {
  const rows = Array.isArray(raw) ? raw : [];
  const list = [];
  const ids = new Set();
  const names = new Set();
  for (const row of rows) {
    const album = normalizeAlbumRecord(row);
    if (!album || ids.has(album.id)) continue;
    const nameKey = album.name.toLowerCase();
    if (names.has(nameKey)) continue;
    ids.add(album.id);
    names.add(nameKey);
    list.push(album);
    if (list.length >= MAX_ALBUMS) break;
  }
  return list;
}

function normalizeHistoryRecord(raw) {
  if (!isPlainObject(raw)) return null;
  const filename = path.basename(asString(raw.filename, ''));
  if (!OUTPUT_FILENAME_RE.test(filename)) return null;

  const createdAt = new Date(asString(raw.createdAt, ''));
  const updatedAt = new Date(asString(raw.updatedAt, ''));
  const createdAtIso = Number.isNaN(createdAt.getTime()) ? nowIso() : createdAt.toISOString();
  const width = clampInt(raw.width, 832, 64, 8192);
  const height = clampInt(raw.height, 1216, 64, 8192);
  const seed = Number.isInteger(raw.seed) && raw.seed >= 0 ? raw.seed : -1;
  const albumCandidate = asString(raw.albumId, '').trim().slice(0, 80);
  const albumId = ALBUM_ID_RE.test(albumCandidate) ? albumCandidate : null;
  const relativePath =
    normalizeRelativePath(raw.relativePath, filename) || relativePathForAlbum(albumId, filename);

  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : crypto.randomUUID(),
    filename,
    relativePath,
    url: buildImageUrl(relativePath),
    albumId,
    parentId: asString(raw.parentId, '').trim().slice(0, 80) || '',
    recordId: asString(raw.recordId, '').trim().slice(0, 80),
    variantId: asString(raw.variantId, '').trim().slice(0, 80),
    comicId: asString(raw.comicId, '').trim().slice(0, 80),
    panelId: asString(raw.panelId, '').trim().slice(0, 80),
    userText: asString(raw.userText, '').slice(0, MAX_INPUT_CHARS),
    prompt: asString(raw.prompt, '').slice(0, MAX_RERENDER_PROMPT),
    llmTags: asString(raw.llmTags, '').slice(0, 8_000),
    characters: normalizeCharacters(raw.characters),
    structured: Boolean(raw.structured),
    action: raw.action === 'img2img' || raw.action === 'comic-compose' ? raw.action : 'generate',
    referenceCount: clampInt(raw.referenceCount, 0, 0, 16),
    promptWarnings: Array.isArray(raw.promptWarnings)
      ? raw.promptWarnings
          .filter((entry) => typeof entry === 'string' && entry.trim())
          .map((entry) => entry.trim().slice(0, 300))
          .slice(0, 6)
      : [],
    negativePrompt: asString(raw.negativePrompt, '').slice(0, 8_000),
    model: asString(raw.model, '').slice(0, 120),
    sampler: asString(raw.sampler, '').slice(0, 80),
    noiseSchedule: asString(raw.noiseSchedule, '').slice(0, 80),
    steps: clampInt(raw.steps, 28, 1, 50),
    scale: Math.round(clampNumber(raw.scale, 5, 1, 10) * 100) / 100,
    cfgRescale: Math.round(clampNumber(raw.cfgRescale, 0, 0, 1) * 100) / 100,
    width,
    height,
    seed,
    qualityToggle: Boolean(raw.qualityToggle),
    ucPresetId: normalizeUcPreset(raw.ucPresetId),
    qualityPresetId: normalizeQualityPreset(raw.qualityPresetId),
    transparentBackground: raw.transparentBackground === true,
    varietyBoost: raw.varietyBoost === true,
    llmProvider: asString(raw.llmProvider, 'openai').slice(0, 40),
    llmModel: asString(raw.llmModel, '').slice(0, 200),
    createdAt: createdAtIso,
    updatedAt: Number.isNaN(updatedAt.getTime()) ? createdAtIso : updatedAt.toISOString(),
    elapsedMs: clampInt(raw.elapsedMs, 0, 0, 3_600_000),
  };
}

function normalizeTextKey(value) {
  return asString(value, '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function normalizeRecordVariant(raw) {
  if (!isPlainObject(raw)) return null;
  const llmTags = asString(raw.llmTags, '').slice(0, 8_000);
  const characters = normalizeCharacters(raw.characters);
  if (!llmTags.trim() && characters.length === 0) return null;
  const id = asString(raw.id, '').trim().slice(0, 80) || crypto.randomUUID();
  const source = ['llm', 'manual', 'legacy'].includes(raw.source) ? raw.source : 'llm';
  const createdAt = new Date(asString(raw.createdAt, ''));
  const updatedAt = new Date(asString(raw.updatedAt, ''));
  return {
    id,
    title: cleanRecordTitle(raw.title),
    llmTags,
    characters,
    negative: asString(raw.negative, '').slice(0, 4_000),
    structured: Boolean(raw.structured),
    source,
    llmModel: asString(raw.llmModel, '').slice(0, 200),
    createdAt: Number.isNaN(createdAt.getTime()) ? nowIso() : createdAt.toISOString(),
    updatedAt: Number.isNaN(updatedAt.getTime()) ? nowIso() : updatedAt.toISOString(),
  };
}

function normalizeRecord(raw) {
  if (!isPlainObject(raw)) return null;
  const userText = asString(raw.userText, '').slice(0, MAX_INPUT_CHARS);
  const variants = [];
  const seen = new Set();
  for (const row of Array.isArray(raw.variants) ? raw.variants : []) {
    if (variants.length >= MAX_VARIANTS_PER_RECORD) break;
    const variant = normalizeRecordVariant(row);
    if (!variant || seen.has(variant.id)) continue;
    seen.add(variant.id);
    variants.push(variant);
  }
  if (variants.length === 0) return null;

  const createdAt = new Date(asString(raw.createdAt, ''));
  const updatedAt = new Date(asString(raw.updatedAt, ''));
  return {
    id: asString(raw.id, '').trim().slice(0, 80) || crypto.randomUUID(),
    userText,
    textKey: normalizeTextKey(userText) || asString(raw.textKey, '').trim().slice(0, MAX_INPUT_CHARS),
    createdAt: Number.isNaN(createdAt.getTime()) ? nowIso() : createdAt.toISOString(),
    updatedAt: Number.isNaN(updatedAt.getTime()) ? nowIso() : updatedAt.toISOString(),
    variants,
  };
}

function normalizeRecordList(rawRows) {
  const rows = Array.isArray(rawRows)
    ? rawRows
    : Array.isArray(rawRows?.records)
      ? rawRows.records
      : [];
  const result = [];
  const seen = new Set();
  for (const row of rows) {
    const record = normalizeRecord(row);
    if (!record || seen.has(record.id)) continue;
    seen.add(record.id);
    result.push(record);
  }
  return result;
}

function normalizeTrashRecord(raw) {
  if (!isPlainObject(raw)) return null;
  const id = asString(raw.id, '').trim().slice(0, 80);
  if (!TRASH_RECORD_ID_RE.test(id)) return null;
  const trashFilename = path.basename(asString(raw.trashFilename, ''));
  if (!trashFilename || trashFilename !== asString(raw.trashFilename, '')) return null;
  const item = normalizeHistoryRecord(raw.item);
  if (!item) return null;
  const deletedAt = new Date(asString(raw.deletedAt, ''));
  return {
    id,
    itemId: asString(raw.itemId, '').trim().slice(0, 80) || item.id,
    filename: item.filename,
    trashFilename,
    item,
    deletedAt: Number.isNaN(deletedAt.getTime()) ? nowIso() : deletedAt.toISOString(),
  };
}

function normalizeTrashList(raw) {
  const rows = Array.isArray(raw) ? raw : Array.isArray(raw?.items) ? raw.items : [];
  const list = [];
  for (const row of rows) {
    const record = normalizeTrashRecord(row);
    if (!record) continue;
    list.push(record);
    if (list.length >= MAX_TRASH) break;
  }
  return list;
}

function normalizePromptRecord(raw) {
  if (!isPlainObject(raw)) return null;
  const name = asString(raw.name, '').replace(/\s+/g, ' ').trim().slice(0, MAX_PROMPT_NAME);
  if (!name) return null;
  const positive = asString(raw.positive, '').trim().slice(0, MAX_RERENDER_PROMPT);
  const negative = asString(raw.negative, '').trim().slice(0, 8_000);
  if (!positive && !negative) return null;
  const createdAt = new Date(asString(raw.createdAt, ''));
  const updatedAt = new Date(asString(raw.updatedAt, ''));
  const createdAtIso = Number.isNaN(createdAt.getTime()) ? nowIso() : createdAt.toISOString();
  return {
    id: asString(raw.id, '').trim().slice(0, 80) || crypto.randomUUID(),
    name,
    positive,
    negative,
    createdAt: createdAtIso,
    updatedAt: Number.isNaN(updatedAt.getTime()) ? createdAtIso : updatedAt.toISOString(),
  };
}

function normalizePromptList(raw) {
  const rows = Array.isArray(raw) ? raw : Array.isArray(raw?.prompts) ? raw.prompts : [];
  const list = [];
  const ids = new Set();
  const names = new Set();
  for (const row of rows) {
    const record = normalizePromptRecord(row);
    if (!record || ids.has(record.id)) continue;
    const nameKey = record.name.toLowerCase();
    if (names.has(nameKey)) continue;
    ids.add(record.id);
    names.add(nameKey);
    list.push(record);
    if (list.length >= MAX_PROMPTS) break;
  }
  return list;
}

function sanitizeTombstoneTable(raw, limit = MAX_SYNC_STATE_ENTRIES) {
  const table = {};
  if (!isPlainObject(raw)) return table;
  const rows = [];
  for (const [id, ts] of Object.entries(raw)) {
    if (typeof id !== 'string' || !id || id.length > 80) continue;
    const time = Date.parse(asString(ts, ''));
    if (!Number.isFinite(time) || time <= 0) continue;
    rows.push([id, new Date(time).toISOString()]);
  }
  rows.sort((one, two) => Date.parse(two[1]) - Date.parse(one[1]));
  for (const [id, ts] of rows.slice(0, limit)) table[id] = ts;
  return table;
}

function capTombstoneTable(table, limit = MAX_SYNC_STATE_ENTRIES) {
  const keys = Object.keys(table);
  if (keys.length <= limit) return table;
  keys.sort((one, two) => Date.parse(table[one]) - Date.parse(table[two]));
  for (const key of keys.slice(0, keys.length - limit)) delete table[key];
  return table;
}

function normalizeSyncState(raw) {
  const source = isPlainObject(raw) ? raw : {};
  const deviceId = asString(source.deviceId, '').trim().slice(0, 80);
  const orderUpdatedAt = new Date(asString(source.orderUpdatedAt, ''));
  return {
    deviceId: deviceId || crypto.randomUUID(),
    orderUpdatedAt: Number.isNaN(orderUpdatedAt.getTime()) ? '' : orderUpdatedAt.toISOString(),
    historyTombstones: sanitizeTombstoneTable(source.historyTombstones),
    albumTombstones: sanitizeTombstoneTable(source.albumTombstones),
    promptTombstones: sanitizeTombstoneTable(source.promptTombstones),
  };
}

function createGalleryStore({
  dataDir,
  outputsDir,
  appVersion,
  queueWrite,
  getConfig,
  saveConfigDirect,
}) {
  const historyFile = path.join(dataDir, 'history.json');
  const recordsFile = path.join(dataDir, 'records.json');
  const albumsFile = path.join(dataDir, 'albums.json');
  const trashFile = path.join(dataDir, 'trash.json');
  const promptsFile = path.join(dataDir, 'prompts.json');
  const diagnosticsFile = path.join(dataDir, 'diagnostics.json');
  const syncStateFile = path.join(dataDir, 'sync-state.json');
  const syncBackupDir = path.join(dataDir, 'backups');

  const albumsDir = path.join(outputsDir, 'albums');
  const trashDir = path.join(outputsDir, '.trash');
  const syncIncomingDir = path.join(outputsDir, '.incoming');

  let historyItems = [];
  let records = [];
  let albums = [];
  let trashItems = [];
  let prompts = [];
  let naiDiagnostics = [];
  let syncState = {
    deviceId: '',
    orderUpdatedAt: '',
    historyTombstones: {},
    albumTombstones: {},
    promptTombstones: {},
  };
  let syncServerHandle = null;
  let syncServerError = '';
  let syncRunning = false;
  let syncProgress = { phase: '', message: '', startedAt: 0 };
  const syncFileHashCache = new Map();

  function resolveOutputPath(relativePath) {
    const segments = asString(relativePath, '').split('/');
    if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
      throw new AppError('图片路径无效。', 400, 'INVALID_PATH');
    }
    const absolute = path.resolve(outputsDir, ...segments);
    const root = path.resolve(outputsDir);
    if (absolute !== root && !absolute.startsWith(`${root}${path.sep}`)) {
      throw new AppError('图片路径超出 outputs 目录。', 400, 'INVALID_PATH');
    }
    return absolute;
  }

  function albumDirectory(albumId) {
    return path.join(albumsDir, albumId);
  }

  function findAlbum(albumId) {
    return albums.find((album) => album.id === albumId) || null;
  }

  function resolveTargetAlbumId(rawValue) {
    if (rawValue === null || rawValue === undefined || rawValue === '') return null;
    if (typeof rawValue !== 'string' || !findAlbum(rawValue)) {
      throw new AppError('目标画册不存在，可能已被删除。', 404, 'ALBUM_NOT_FOUND');
    }
    return rawValue;
  }

  function imageAbsolutePathForItem(item) {
    const relative =
      normalizeRelativePath(item.relativePath, item.filename) ||
      relativePathForAlbum(item.albumId, item.filename);
    return resolveOutputPath(relative);
  }

  function outputCandidatesForItem(item) {
    return [
      ...new Set(
        [
          normalizeRelativePath(item.relativePath, item.filename),
          relativePathForAlbum(item.albumId, item.filename),
          item.filename,
        ].filter(Boolean),
      ),
    ];
  }

  async function findExistingOutputPath(item) {
    for (const candidate of outputCandidatesForItem(item)) {
      if (!normalizeRelativePath(candidate, item.filename)) continue;
      const absolute = resolveOutputPath(candidate);
      if (await fileExists(absolute)) {
        return { relativePath: candidate, absolutePath: absolute };
      }
    }
    return null;
  }

  async function persistHistory() {
    const snapshot = clone(historyItems);
    await queueWrite(() => atomicWriteJson(historyFile, snapshot));
  }

  async function persistRecords() {
    const snapshot = clone(records);
    await queueWrite(() => atomicWriteJson(recordsFile, snapshot));
  }

  async function persistAlbums() {
    const snapshot = clone(albums);
    await queueWrite(() => atomicWriteJson(albumsFile, snapshot));
  }

  async function persistTrash() {
    const snapshot = clone(trashItems);
    await queueWrite(() => atomicWriteJson(trashFile, snapshot));
  }

  async function persistPrompts() {
    const snapshot = clone(prompts);
    await queueWrite(() => atomicWriteJson(promptsFile, snapshot));
  }

  async function persistSyncState() {
    const snapshot = {
      deviceId: syncState.deviceId,
      orderUpdatedAt: syncState.orderUpdatedAt,
      historyTombstones: { ...syncState.historyTombstones },
      albumTombstones: { ...syncState.albumTombstones },
      promptTombstones: { ...syncState.promptTombstones },
    };
    await queueWrite(() => atomicWriteJson(syncStateFile, snapshot));
  }

  function markHistoryGone(id) {
    if (typeof id !== 'string' || !id) return;
    syncState.historyTombstones[id] = nowIso();
    capTombstoneTable(syncState.historyTombstones);
    const index = historyItems.findIndex((item) => item.id === id);
    if (index >= 0) historyItems.splice(index, 1);
  }

  function markAlbumGone(id) {
    if (typeof id !== 'string' || !id) return;
    syncState.albumTombstones[id] = nowIso();
    capTombstoneTable(syncState.albumTombstones);
  }

  function markPromptGone(id) {
    if (typeof id !== 'string' || !id) return;
    syncState.promptTombstones[id] = nowIso();
    capTombstoneTable(syncState.promptTombstones);
  }

  /* 元数据读写与 ZIP 导出 ------------------------------------------------ */

  function getMetadataSnapshot(item) {
    return buildMetadataSnapshot(item, appVersion);
  }

  async function attachMetadataForItem(item) {
    if (!item) throw new AppError('作品不存在。', 404, 'HISTORY_NOT_FOUND');
    const metadata = getMetadataSnapshot(item);
    const absolute = imageAbsolutePathForItem(item);

    if (!(await fileExists(absolute))) {
      throw new AppError('这条记录的原图文件已不存在。', 404, 'HISTORY_FILE_MISSING');
    }

    try {
      const buffer = await fs.readFile(absolute);
      const embedded = embedPngMetadata(buffer, metadata);
      if (embedded !== buffer && !embedded.equals(buffer)) {
        await fs.writeFile(absolute, embedded);
      }
    } catch (error) {
      console.warn(`[metadata] 无法写入 PNG 元数据 ${item.filename}：${error.message}`);
    }

    await atomicWriteJson(sidecarPathForImage(absolute), metadata);
    return metadata;
  }

  async function removeMetadataSidecarForImage(absoluteImagePath) {
    await fs.rm(sidecarPathForImage(absoluteImagePath), { force: true }).catch(() => {});
  }

  async function syncMetadataBatch(rawIds) {
    const ids = Array.isArray(rawIds) ? rawIds.filter((id) => typeof id === 'string' && id) : null;
    const targets =
      ids && ids.length > 0
        ? ids.map((id) => historyItems.find((item) => item.id === id)).filter(Boolean)
        : historyItems;

    let synced = 0;
    const failed = [];
    for (const item of targets) {
      try {
        await attachMetadataForItem(item);
        synced += 1;
      } catch (error) {
        failed.push({ id: item.id, filename: item.filename, message: error.message });
      }
    }
    return { synced, failed, total: historyItems.length };
  }

  function buildMetadataArchive() {
    const zip = new AdmZip();
    const used = new Set();
    const manifest = {
      schema: 'nai-atelier.metadata/1',
      app: 'NAI Atelier',
      appVersion,
      exportedAt: nowIso(),
      count: historyItems.length,
    };

    for (const item of historyItems) {
      const base = sidecarNameForFilename(item.filename);
      let entryName = base;
      let counter = 2;
      while (used.has(entryName)) {
        entryName = base.replace(/\.json$/i, `-${counter}.json`);
        counter += 1;
      }
      used.add(entryName);
      zip.addFile(
        entryName,
        Buffer.from(`${JSON.stringify(getMetadataSnapshot(item), null, 2)}\n`, 'utf8'),
      );
    }
    zip.addFile('manifest.json', Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'));
    return { buffer: zip.toBuffer(), count: historyItems.length };
  }

  /** 新增：按选中作品或指定画册打包原图 PNG（及可选配套 JSON）为 ZIP 下载。 */
  async function buildImagesArchive({ ids = null, albumId = null, includeMetadata = true } = {}) {
    let targets = historyItems;
    if (Array.isArray(ids) && ids.length > 0) {
      const set = new Set(ids.filter((id) => typeof id === 'string' && id));
      targets = historyItems.filter((item) => set.has(item.id));
    } else if (albumId === 'uncategorized') {
      targets = historyItems.filter((item) => !item.albumId);
    } else if (typeof albumId === 'string' && albumId) {
      targets = historyItems.filter((item) => item.albumId === albumId);
    }

    if (targets.length === 0) {
      throw new AppError('没有可打包导出的作品。', 400, 'ARCHIVE_EMPTY');
    }

    const zip = new AdmZip();
    const usedNames = new Set();
    let count = 0;

    for (const item of targets.slice(0, MAX_HISTORY)) {
      const found = await findExistingOutputPath(item);
      if (!found) continue;
      const buf = await fs.readFile(found.absolutePath).catch(() => null);
      if (!buf) continue;

      let name = item.filename;
      let suffix = 2;
      while (usedNames.has(name)) {
        const ext = path.extname(item.filename);
        const base = path.basename(item.filename, ext);
        name = `${base}-${suffix}${ext}`;
        suffix += 1;
      }
      usedNames.add(name);
      zip.addFile(name, buf);
      if (includeMetadata) {
        zip.addFile(
          sidecarNameForFilename(name),
          Buffer.from(`${JSON.stringify(getMetadataSnapshot(item), null, 2)}\n`, 'utf8'),
        );
      }
      count += 1;
    }

    if (count === 0) {
      throw new AppError('选中的作品原图文件均不存在。', 404, 'HISTORY_FILE_MISSING');
    }
    return { buffer: zip.toBuffer(), count };
  }

  /* 创作记录 ------------------------------------------------------------- */

  function findRecordById(recordId) {
    return records.find((record) => record.id === recordId) || null;
  }

  function findRecordByText(userText) {
    const key = normalizeTextKey(userText);
    if (!key) return null;
    return records.find((record) => record.textKey === key) || null;
  }

  function recordImages(recordId) {
    return historyItems.filter((item) => item.recordId === recordId);
  }

  function recordDisplayTitle(record, variant = null) {
    const chosen = variant || record?.variants?.[0];
    return (
      cleanRecordTitle(chosen?.title) ||
      fallbackRecordTitle(record?.userText, chosen?.llmTags) ||
      '未命名记录'
    );
  }

  function publicRecord(record) {
    const images = recordImages(record.id).sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );
    const countByVariant = new Map();
    for (const item of images) {
      countByVariant.set(item.variantId, (countByVariant.get(item.variantId) || 0) + 1);
    }
    return {
      id: record.id,
      userText: record.userText,
      title: recordDisplayTitle(record),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      variants: record.variants.map((variant) => ({
        ...clone(variant),
        title: recordDisplayTitle(record, variant),
        imageCount: countByVariant.get(variant.id) || 0,
      })),
      variantCount: record.variants.length,
      imageCount: images.length,
      coverId: images[0]?.id || '',
      coverUrl: images[0]?.url || '',
      latestImageAt: images[0]?.createdAt || '',
      albumIds: [...new Set(images.map((item) => item.albumId).filter(Boolean))],
    };
  }

  function publicRecordList() {
    return records
      .map(publicRecord)
      .sort((a, b) => {
        const aTime = new Date(a.updatedAt || a.latestImageAt || a.createdAt).getTime();
        const bTime = new Date(b.updatedAt || b.latestImageAt || b.createdAt).getTime();
        return bTime - aTime;
      });
  }

  function makeRecordVariant({
    title,
    llmTags,
    characters = [],
    negative = '',
    structured = false,
    source = 'llm',
    llmModel = '',
    createdAt,
  }) {
    const now = createdAt || nowIso();
    const normalizedCharacters = normalizeCharacters(characters);
    const fallbackTags =
      asString(llmTags, '').trim() ||
      normalizedCharacters.map((item) => item.name || item.prompt).join(', ');
    return {
      id: crypto.randomUUID(),
      title: cleanRecordTitle(title) || fallbackRecordTitle('', fallbackTags),
      llmTags: asString(llmTags, '').slice(0, 8_000),
      characters: normalizedCharacters,
      negative: asString(negative, '').slice(0, 4_000),
      structured: Boolean(structured),
      source: ['llm', 'manual', 'legacy'].includes(source) ? source : 'llm',
      llmModel: asString(llmModel, '').slice(0, 200),
      createdAt: now,
      updatedAt: now,
    };
  }

  async function createRecordWithVariant(
    userText,
    { title, llmTags, characters = [], negative = '', structured = false, source = 'llm', llmModel = '' },
  ) {
    if (records.length >= MAX_RECORDS) {
      const removable = records.filter((record) => recordImages(record.id).length === 0);
      for (const record of removable) {
        const index = records.indexOf(record);
        if (index >= 0) records.splice(index, 1);
        if (records.length < MAX_RECORDS) break;
      }
      if (records.length >= MAX_RECORDS) {
        throw new AppError('记录数量已达到上限。', 409, 'RECORD_LIMIT');
      }
    }

    const now = nowIso();
    const variant = makeRecordVariant({
      title,
      llmTags,
      characters,
      negative,
      structured,
      source,
      llmModel,
      createdAt: now,
    });
    const record = {
      id: crypto.randomUUID(),
      userText: asString(userText, '').slice(0, MAX_INPUT_CHARS),
      textKey: normalizeTextKey(userText),
      createdAt: now,
      updatedAt: now,
      variants: [variant],
    };
    records.unshift(record);
    await persistRecords();
    return { record, variant };
  }

  async function appendRecordVariant(
    record,
    { title, llmTags, characters = [], negative = '', structured = false, source = 'llm', llmModel = '' },
  ) {
    if (record.variants.length >= MAX_VARIANTS_PER_RECORD) {
      throw new AppError(
        `同一条记录最多保存 ${MAX_VARIANTS_PER_RECORD} 个 Tag 版本。`,
        409,
        'VARIANT_LIMIT',
      );
    }
    const variant = makeRecordVariant({
      title,
      llmTags,
      characters,
      negative,
      structured,
      source,
      llmModel,
    });
    record.variants.push(variant);
    record.updatedAt = nowIso();
    await persistRecords();
    return variant;
  }

  async function updateRecordVariant(recordId, variantId, payload) {
    const record = findRecordById(recordId);
    if (!record) {
      throw new AppError('没有找到这条记录，可能已被清理。', 404, 'RECORD_NOT_FOUND');
    }
    const variant = record.variants.find((entry) => entry.id === variantId);
    if (!variant) {
      throw new AppError('没有找到这个 Tag 版本。', 404, 'VARIANT_NOT_FOUND');
    }
    const body = isPlainObject(payload) ? payload : {};
    if (Object.prototype.hasOwnProperty.call(body, 'title')) {
      variant.title = cleanRecordTitle(body.title) || fallbackRecordTitle('', variant.llmTags);
    }
    if (Object.prototype.hasOwnProperty.call(body, 'llmTags')) {
      const tags = asString(body.llmTags, '').slice(0, 8_000).trim();
      if (!tags && (!Array.isArray(variant.characters) || variant.characters.length === 0)) {
        throw new AppError('Tag 提示词不能为空。', 400, 'EMPTY_TAGS');
      }
      variant.llmTags = tags;
    }
    if (Array.isArray(body.characters)) {
      variant.characters = normalizeCharacters(body.characters);
    }
    variant.updatedAt = nowIso();
    record.updatedAt = variant.updatedAt;
    await persistRecords();
    return { record, variant };
  }

  function ensureRecordForHistoryItem(item) {
    let changed = false;
    let record = item.recordId ? findRecordById(item.recordId) : null;
    if (record) {
      let variant = item.variantId
        ? record.variants.find((entry) => entry.id === item.variantId)
        : null;
      if (!variant) {
        variant = record.variants[0];
        if (!variant) {
          variant = makeRecordVariant({
            title: fallbackRecordTitle('', item.llmTags),
            llmTags: item.llmTags || item.prompt,
            characters: item.characters,
            structured: item.structured,
            source: 'legacy',
            llmModel: item.llmModel,
            createdAt: item.createdAt,
          });
          record.variants.push(variant);
        }
        item.variantId = variant.id;
        changed = true;
      }
      if (!item.recordId) {
        item.recordId = record.id;
        changed = true;
      }
      if (item.userText !== record.userText) {
        item.userText = record.userText;
        changed = true;
      }
      return { record, variant, changed };
    }

    const createdAt = item.createdAt || nowIso();
    const variant = makeRecordVariant({
      title: fallbackRecordTitle('', item.llmTags),
      llmTags: item.llmTags || item.prompt,
      characters: item.characters,
      structured: item.structured,
      source: 'legacy',
      llmModel: item.llmModel,
      createdAt,
    });
    record = {
      id: crypto.randomUUID(),
      userText: '',
      textKey: '',
      createdAt,
      updatedAt: createdAt,
      variants: [variant],
    };
    records.push(record);
    item.recordId = record.id;
    item.variantId = variant.id;
    item.userText = '';
    return { record, variant, changed: true };
  }

  async function migrateHistoryRecords() {
    let historyChanged = false;
    let recordsChanged = false;
    for (const item of historyItems) {
      const beforeRecord = item.recordId;
      const beforeVariant = item.variantId;
      const beforeText = item.userText;
      const result = ensureRecordForHistoryItem(item);
      if (result.changed || result.record.createdAt === result.record.updatedAt) {
        recordsChanged = true;
      }
      if (
        item.recordId !== beforeRecord ||
        item.variantId !== beforeVariant ||
        item.userText !== beforeText
      ) {
        historyChanged = true;
      }
    }
    if (historyChanged) await persistHistory();
    if (recordsChanged) await persistRecords();
  }

  /* 历史作品与画册管理 --------------------------------------------------- */

  async function addHistoryRecord(record) {
    historyItems.unshift(record);
    if (historyItems.length > MAX_HISTORY) {
      historyItems = historyItems.slice(0, MAX_HISTORY);
    }
    try {
      await persistHistory();
    } catch (error) {
      console.error('[storage] 历史记录写入失败：', error.message);
    }
  }

  function makeHistoryRecord({
    filename,
    relativePath,
    albumId = null,
    parentId = '',
    recordId = '',
    variantId = '',
    comicId = '',
    panelId = '',
    userText = '',
    prompt,
    llmTags,
    characters = [],
    negativePrompt = '',
    promptWarnings = [],
    structured = false,
    action = 'generate',
    referenceCount = 0,
    novai,
    seed,
    llmProvider,
    llmModel,
    startedAt,
  }) {
    const safeRelativePath = relativePath || relativePathForAlbum(albumId, filename);
    const createdAt = nowIso();
    return {
      id: crypto.randomUUID(),
      filename,
      relativePath: safeRelativePath,
      url: buildImageUrl(safeRelativePath),
      albumId,
      parentId,
      recordId,
      variantId,
      comicId,
      panelId,
      userText,
      prompt,
      llmTags,
      characters: Array.isArray(characters) ? characters : [],
      structured: Boolean(structured),
      action,
      referenceCount: Number(referenceCount) || 0,
      promptWarnings: Array.isArray(promptWarnings) ? promptWarnings.slice(0, 6) : [],
      negativePrompt: negativePrompt || novai.negativePrompt,
      model: novai.model,
      sampler: novai.sampler,
      noiseSchedule: novai.noiseSchedule,
      steps: novai.steps,
      scale: novai.scale,
      cfgRescale: novai.cfgRescale,
      width: novai.width,
      height: novai.height,
      seed,
      qualityToggle: novai.qualityToggle,
      ucPresetId: novai.ucPresetId,
      qualityPresetId: novai.qualityPresetId,
      transparentBackground: Boolean(novai.transparentBackground),
      varietyBoost: Boolean(novai.varietyBoost),
      llmProvider,
      llmModel,
      createdAt,
      updatedAt: createdAt,
      elapsedMs: Date.now() - (startedAt || Date.now()),
    };
  }

  /** 把任意已合成的 PNG（如三合一漫画成品页）直接保存入画廊与画册。 */
  async function saveComposedImageToGallery({
    buffer,
    extension = 'png',
    albumId = null,
    comicId = '',
    title = '合成漫画',
    userText = '',
    prompt = 'comic composition',
    width = 1024,
    height = 1024,
  }) {
    const targetAlbumId = resolveTargetAlbumId(albumId);
    const filename = makeOutputFilename(extension);
    const relativePath = relativePathForAlbum(targetAlbumId, filename);
    const absolutePath = resolveOutputPath(relativePath);
    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    await fs.writeFile(absolutePath, buffer);

    const { record, variant } = await createRecordWithVariant(userText || title, {
      title,
      llmTags: prompt,
      source: 'manual',
      llmModel: 'comic-composer',
    });

    const cfg = getConfig();
    const item = makeHistoryRecord({
      filename,
      relativePath,
      albumId: targetAlbumId,
      recordId: record.id,
      variantId: variant.id,
      comicId,
      userText: userText || title,
      prompt,
      llmTags: prompt,
      action: 'comic-compose',
      novai: {
        ...cfg.novelai,
        model: 'comic-composer',
        width,
        height,
      },
      seed: 0,
      llmProvider: 'local',
      llmModel: 'comic-composer',
      startedAt: Date.now(),
    });

    await addHistoryRecord(item);
    await attachMetadataForItem(item).catch(() => {});
    return clone(item);
  }

  function publicAlbumList() {
    const counts = new Map();
    const newestByAlbum = new Map();
    const byId = new Map();
    for (const item of historyItems) {
      byId.set(item.id, item);
      if (!item.albumId) continue;
      counts.set(item.albumId, (counts.get(item.albumId) || 0) + 1);
      if (!newestByAlbum.has(item.albumId)) newestByAlbum.set(item.albumId, item);
    }
    return albums.map((album) => {
      const explicit = album.coverId ? byId.get(album.coverId) : null;
      const explicitValid = explicit && explicit.albumId === album.id ? explicit : null;
      const fallback = newestByAlbum.get(album.id) || null;
      const cover = explicitValid || fallback;
      return {
        ...album,
        coverId: cover ? cover.id : '',
        coverUrl: cover ? buildImageUrl(cover.relativePath) : '',
        explicitCoverId: explicitValid ? explicitValid.id : '',
        count: counts.get(album.id) || 0,
      };
    });
  }

  function clearAlbumCoverForItem(item) {
    let changed = false;
    for (const album of albums) {
      if (album.coverId && album.coverId === item.id) {
        album.coverId = '';
        changed = true;
      }
    }
    return changed;
  }

  async function setAlbumCover(albumId, historyId) {
    const album = findAlbum(albumId);
    if (!album) throw new AppError('画册不存在，可能已被删除。', 404, 'ALBUM_NOT_FOUND');

    if (historyId === null || historyId === undefined || historyId === '') {
      if (album.coverId) {
        album.coverId = '';
        album.updatedAt = nowIso();
        await persistAlbums();
      }
      return publicAlbumList().find((entry) => entry.id === albumId);
    }
    if (typeof historyId !== 'string') {
      throw new AppError('封面作品 ID 无效。', 400, 'INVALID_COVER');
    }
    const item = historyItems.find((entry) => entry.id === historyId);
    if (!item) throw new AppError('没有找到这张作品，无法设为封面。', 404, 'HISTORY_NOT_FOUND');
    if (item.albumId !== albumId) {
      throw new AppError('只能把画册内的作品设为封面。', 400, 'COVER_NOT_IN_ALBUM');
    }
    album.coverId = item.id;
    album.updatedAt = nowIso();
    await persistAlbums();
    return publicAlbumList().find((entry) => entry.id === albumId);
  }

  async function createAlbum(rawName) {
    const name = normalizeAlbumName(rawName);
    if (!name) throw new AppError('请填写画册名称。', 400, 'ALBUM_NAME_REQUIRED');
    if (albums.length >= MAX_ALBUMS) {
      throw new AppError(`画册数量已达上限（${MAX_ALBUMS} 个）。`, 409, 'ALBUM_LIMIT');
    }
    if (albums.some((album) => album.name.toLowerCase() === name.toLowerCase())) {
      throw new AppError(`画册「${name}」已存在。`, 409, 'ALBUM_EXISTS');
    }

    const album = {
      id: crypto.randomUUID(),
      name,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      coverId: '',
    };
    albums.push(album);

    try {
      await fs.mkdir(albumDirectory(album.id), { recursive: true });
      await persistAlbums();
    } catch (error) {
      albums = albums.filter((entry) => entry.id !== album.id);
      await fs.rm(albumDirectory(album.id), { recursive: true, force: true }).catch(() => {});
      throw error;
    }
    return { ...album, count: 0, coverUrl: '' };
  }

  async function renameAlbum(albumId, rawName) {
    const album = findAlbum(albumId);
    if (!album) throw new AppError('画册不存在，可能已被删除。', 404, 'ALBUM_NOT_FOUND');
    const name = normalizeAlbumName(rawName);
    if (!name) throw new AppError('请填写画册名称。', 400, 'ALBUM_NAME_REQUIRED');
    if (
      albums.some((entry) => entry.id !== album.id && entry.name.toLowerCase() === name.toLowerCase())
    ) {
      throw new AppError(`画册「${name}」已存在。`, 409, 'ALBUM_EXISTS');
    }
    const previousName = album.name;
    album.name = name;
    album.updatedAt = nowIso();
    try {
      await persistAlbums();
    } catch (error) {
      album.name = previousName;
      throw error;
    }
    return publicAlbumList().find((entry) => entry.id === album.id) || album;
  }

  async function cleanupEmptyAlbumDir(albumId) {
    if (!albumId) return;
    try {
      const entries = await fs.readdir(albumDirectory(albumId));
      if (entries.length === 0) await fs.rmdir(albumDirectory(albumId));
    } catch {
      // ignore
    }
  }

  async function rescueUnindexedAlbumFiles(albumId) {
    const directory = albumDirectory(albumId);
    let entries;
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch {
      return 0;
    }
    let moved = 0;
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const source = path.join(directory, entry.name);
      let target = path.join(outputsDir, entry.name);
      let counter = 1;
      while (await fileExists(target)) {
        const extension = path.extname(entry.name);
        const base = path.basename(entry.name, extension);
        target = path.join(outputsDir, `${base}-orphan-${counter}${extension}`);
        counter += 1;
      }
      try {
        await fs.rename(source, target);
        moved += 1;
      } catch (error) {
        console.warn(`[albums] 无法移出画册文件 ${entry.name}：${error.message}`);
      }
    }
    return moved;
  }

  async function relocateHistoryItem(item, targetAlbumId) {
    const found = await findExistingOutputPath(item);
    if (!found) {
      throw new AppError('这条记录的原图文件已不存在。', 404, 'HISTORY_FILE_MISSING');
    }
    const currentPath = found.absolutePath;
    const targetRelative = relativePathForAlbum(targetAlbumId, item.filename);
    const targetPath = resolveOutputPath(targetRelative);

    if (path.resolve(currentPath) !== path.resolve(targetPath)) {
      await fs.mkdir(path.dirname(targetPath), { recursive: true });
      if (await fileExists(targetPath)) {
        throw new AppError('目标画册中已存在同名文件，无法移动。', 409, 'OUTPUT_EXISTS');
      }
      await fs.rename(currentPath, targetPath);
    }

    const previousAlbumId = item.albumId;
    item.relativePath = targetRelative;
    item.url = buildImageUrl(targetRelative);
    item.albumId = targetAlbumId;
    if (previousAlbumId !== targetAlbumId) item.updatedAt = nowIso();
    if (previousAlbumId !== targetAlbumId) await cleanupEmptyAlbumDir(previousAlbumId);

    if (path.resolve(currentPath) !== path.resolve(targetPath)) {
      const oldSidecar = sidecarPathForImage(currentPath);
      const targetSidecar = sidecarPathForImage(targetPath);
      if (await fileExists(oldSidecar)) {
        await fs.rename(oldSidecar, targetSidecar).catch(async () => {
          await fs.rm(oldSidecar, { force: true }).catch(() => {});
        });
      }
    }
    try {
      await attachMetadataForItem(item);
    } catch (error) {
      console.warn(`[metadata] 移动后刷新元数据失败：${error.message}`);
    }
    return item;
  }

  async function moveHistoryItemToAlbum(historyId, targetAlbumId) {
    const item = historyItems.find((entry) => entry.id === historyId);
    if (!item) throw new AppError('没有找到这条历史记录，可能已被清理。', 404, 'HISTORY_NOT_FOUND');

    let albumId = null;
    if (targetAlbumId !== null && targetAlbumId !== undefined && targetAlbumId !== '') {
      if (typeof targetAlbumId !== 'string' || !findAlbum(targetAlbumId)) {
        throw new AppError('目标画册不存在，可能已被删除。', 404, 'ALBUM_NOT_FOUND');
      }
      albumId = targetAlbumId;
    }

    const previousAlbumId = item.albumId;
    await relocateHistoryItem(item, albumId);
    await persistHistory();
    if (previousAlbumId !== albumId && clearAlbumCoverForItem(item)) {
      await persistAlbums();
    }
    return item;
  }

  async function deleteAlbum(albumId) {
    const album = findAlbum(albumId);
    if (!album) throw new AppError('画册不存在，可能已被删除。', 404, 'ALBUM_NOT_FOUND');

    const affected = historyItems.filter((item) => item.albumId === albumId);
    const errors = [];
    let moved = 0;
    for (const item of affected) {
      try {
        await relocateHistoryItem(item, null);
        moved += 1;
      } catch (error) {
        errors.push(`${item.filename}: ${error.message}`);
      }
    }
    if (moved > 0) await persistHistory();
    if (errors.length > 0) {
      throw new AppError(
        `画册中部分图片移动失败，画册未删除：${errors.slice(0, 3).join('；')}`,
        500,
        'ALBUM_DELETE_FAILED',
      );
    }

    const rescued = await rescueUnindexedAlbumFiles(albumId);
    albums = albums.filter((entry) => entry.id !== albumId);
    markAlbumGone(albumId);
    await persistAlbums();
    await persistSyncState();
    await fs.rmdir(albumDirectory(albumId)).catch(() => {});
    return { deleted: albumId, moved, rescued };
  }

  async function reorderHistoryItems(rawIds) {
    const ids = Array.isArray(rawIds) ? rawIds : [];
    const unique = [];
    for (const id of ids) {
      if (typeof id !== 'string' || !id) continue;
      if (!unique.includes(id)) unique.push(id);
      if (unique.length >= MAX_HISTORY) break;
    }
    if (unique.length === 0) throw new AppError('排序列表为空。', 400, 'ORDER_IDS_REQUIRED');

    const byId = new Map(historyItems.map((item) => [item.id, item]));
    const ordered = unique.map((id) => byId.get(id)).filter(Boolean);
    if (ordered.length === 0) {
      throw new AppError('排序列表中没有有效作品。', 400, 'ORDER_IDS_INVALID');
    }

    const orderedIds = new Set(ordered.map((item) => item.id));
    const slots = [];
    historyItems.forEach((item, index) => {
      if (orderedIds.has(item.id)) slots.push(index);
    });
    slots.forEach((slot, offset) => {
      historyItems[slot] = ordered[offset];
    });

    syncState.orderUpdatedAt = nowIso();
    await persistHistory();
    await persistSyncState();
    return clone(historyItems);
  }

  async function moveHistoryItemsToAlbum(rawIds, rawAlbumId) {
    const ids = Array.isArray(rawIds) ? rawIds : [];
    const unique = [];
    for (const id of ids) {
      if (typeof id !== 'string' || !id) continue;
      if (!unique.includes(id)) unique.push(id);
      if (unique.length >= MAX_BATCH_IDS) break;
    }
    if (unique.length === 0) throw new AppError('请选择要移动的作品。', 400, 'IDS_REQUIRED');

    let albumId = null;
    if (rawAlbumId !== null && rawAlbumId !== undefined && rawAlbumId !== '') {
      if (typeof rawAlbumId !== 'string' || !findAlbum(rawAlbumId)) {
        throw new AppError('目标画册不存在，可能已被删除。', 404, 'ALBUM_NOT_FOUND');
      }
      albumId = rawAlbumId;
    }

    const moved = [];
    const failed = [];
    let coversChanged = false;
    for (const id of unique) {
      const item = historyItems.find((entry) => entry.id === id);
      if (!item) {
        failed.push({ id, message: '没有找到这条历史记录' });
        continue;
      }
      const previousAlbumId = item.albumId;
      try {
        await relocateHistoryItem(item, albumId);
        moved.push(item);
        if (previousAlbumId !== albumId && clearAlbumCoverForItem(item)) coversChanged = true;
      } catch (error) {
        failed.push({ id, message: error.message });
      }
    }

    if (moved.length > 0) await persistHistory();
    if (coversChanged) await persistAlbums();
    return { items: clone(moved), moved: moved.length, failed };
  }

  /* 回收站 --------------------------------------------------------------- */

  function publicTrashList() {
    return trashItems.map((record) => ({
      id: record.id,
      filename: record.filename,
      url: `/trash-files/${encodeURIComponent(record.trashFilename)}`,
      deletedAt: record.deletedAt,
      createdAt: record.item.createdAt,
      albumId: record.item.albumId,
      prompt: record.item.prompt,
      width: record.item.width,
      height: record.item.height,
      model: record.item.model,
    }));
  }

  async function uniqueTrashFilename(originalFilename) {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const candidate = `${crypto.randomBytes(6).toString('hex')}-${originalFilename}`;
      if (!(await fileExists(path.join(trashDir, candidate)))) return candidate;
    }
    throw new AppError('无法为回收站文件生成唯一文件名。', 500, 'TRASH_NAME_CONFLICT');
  }

  async function moveHistoryItemToTrash(item) {
    const found = await findExistingOutputPath(item);
    if (!found) return null;

    const trashFilename = await uniqueTrashFilename(item.filename);
    await fs.mkdir(trashDir, { recursive: true });
    await fs.rename(found.absolutePath, path.join(trashDir, trashFilename));
    await removeMetadataSidecarForImage(found.absolutePath);

    const record = {
      id: crypto.randomUUID(),
      itemId: item.id,
      filename: item.filename,
      trashFilename,
      item: clone(item),
      deletedAt: nowIso(),
    };
    trashItems.unshift(record);

    while (trashItems.length > MAX_TRASH) {
      const overflow = trashItems.pop();
      if (!overflow) break;
      await fs.rm(path.join(trashDir, overflow.trashFilename), { force: true }).catch(() => {});
      markHistoryGone(overflow.itemId || overflow.item?.id);
    }
    return record;
  }

  async function deleteHistoryItem(historyId, { permanent = false } = {}) {
    const index = historyItems.findIndex((entry) => entry.id === historyId);
    if (index < 0) throw new AppError('没有找到这条历史记录，可能已被清理。', 404, 'HISTORY_NOT_FOUND');

    const item = historyItems[index];
    let trashed = false;

    if (permanent) {
      for (const candidate of outputCandidatesForItem(item)) {
        if (!normalizeRelativePath(candidate, item.filename)) continue;
        const absolute = resolveOutputPath(candidate);
        await fs.rm(absolute, { force: true }).catch(() => {});
        await removeMetadataSidecarForImage(absolute);
      }
      await fs.rm(path.join(outputsDir, item.filename), { force: true }).catch(() => {});
      await fs
        .rm(sidecarPathForImage(path.join(outputsDir, item.filename)), { force: true })
        .catch(() => {});
    } else {
      const record = await moveHistoryItemToTrash(item);
      trashed = Boolean(record);
      if (!trashed) {
        await fs.rm(path.join(outputsDir, item.filename), { force: true }).catch(() => {});
      }
    }

    historyItems.splice(index, 1);
    if (permanent) markHistoryGone(item.id);
    await persistHistory();
    if (trashed) await persistTrash();
    if (permanent) await persistSyncState();
    if (clearAlbumCoverForItem(item)) await persistAlbums();
    await cleanupEmptyAlbumDir(item.albumId);
    return { item, trashed };
  }

  async function batchTrashHistoryItems(rawIds) {
    const ids = Array.isArray(rawIds) ? rawIds : [];
    const unique = [];
    for (const id of ids) {
      if (typeof id !== 'string' || !id) continue;
      if (!unique.includes(id)) unique.push(id);
      if (unique.length >= MAX_BATCH_IDS) break;
    }
    if (unique.length === 0) throw new AppError('请选择要删除的作品。', 400, 'IDS_REQUIRED');

    const trashedIds = [];
    const failed = [];
    let coversChanged = false;

    for (const id of unique) {
      const index = historyItems.findIndex((entry) => entry.id === id);
      if (index < 0) {
        failed.push({ id, message: '没有找到这条历史记录' });
        continue;
      }
      const item = historyItems[index];
      try {
        const record = await moveHistoryItemToTrash(item);
        trashedIds.push(id);
        if (!record) {
          await fs.rm(path.join(outputsDir, item.filename), { force: true }).catch(() => {});
        }
        historyItems.splice(index, 1);
        if (clearAlbumCoverForItem(item)) coversChanged = true;
        await cleanupEmptyAlbumDir(item.albumId);
      } catch (error) {
        failed.push({ id, message: error.message });
      }
    }

    if (trashedIds.length > 0) await persistHistory();
    if (trashedIds.length > 0) await persistTrash();
    if (coversChanged) await persistAlbums();
    return { trashed: trashedIds, failed };
  }

  async function restoreTrashItem(trashId) {
    const index = trashItems.findIndex((entry) => entry.id === trashId);
    if (index < 0) throw new AppError('回收站中没有这条记录，可能已被清理。', 404, 'TRASH_NOT_FOUND');

    const record = trashItems[index];
    const source = path.join(trashDir, record.trashFilename);
    if (!(await fileExists(source))) {
      trashItems.splice(index, 1);
      await persistTrash();
      throw new AppError('回收站中的图片文件已不存在。', 404, 'TRASH_FILE_MISSING');
    }

    const original = record.item;
    const albumId = original.albumId && findAlbum(original.albumId) ? original.albumId : null;
    let filename = original.filename;
    let targetRelative = relativePathForAlbum(albumId, filename);
    let targetAbsolute = resolveOutputPath(targetRelative);

    const originalExtension = path.extname(original.filename).replace('.', '').toLowerCase();
    const extension = originalExtension === 'jpeg' ? 'jpg' : originalExtension || 'png';
    let guard = 0;
    while (await fileExists(targetAbsolute)) {
      filename = makeOutputFilename(extension);
      targetRelative = relativePathForAlbum(albumId, filename);
      targetAbsolute = resolveOutputPath(targetRelative);
      guard += 1;
      if (guard > 20) {
        throw new AppError('无法为恢复的图片生成唯一文件名。', 500, 'OUTPUT_EXISTS');
      }
    }

    await fs.mkdir(path.dirname(targetAbsolute), { recursive: true });
    await fs.rename(source, targetAbsolute);

    const restored = normalizeHistoryRecord({
      ...original,
      id: historyItems.some((entry) => entry.id === original.id) ? crypto.randomUUID() : original.id,
      filename,
      relativePath: targetRelative,
      albumId,
      updatedAt: nowIso(),
    });
    if (!restored) throw new AppError('回收站记录已损坏，无法恢复。', 500, 'TRASH_INVALID');

    historyItems.unshift(restored);
    if (historyItems.length > MAX_HISTORY) historyItems = historyItems.slice(0, MAX_HISTORY);
    trashItems.splice(index, 1);
    if (syncState.historyTombstones[restored.id]) {
      delete syncState.historyTombstones[restored.id];
      await persistSyncState();
    }
    await persistHistory();
    await persistTrash();
    try {
      await attachMetadataForItem(restored);
    } catch (error) {
      console.warn(`[metadata] 恢复后写入元数据失败：${error.message}`);
    }
    return restored;
  }

  async function deleteTrashItem(trashId, { keepRecord = false } = {}) {
    const index = trashItems.findIndex((entry) => entry.id === trashId);
    if (index < 0) throw new AppError('回收站中没有这条记录，可能已被清理。', 404, 'TRASH_NOT_FOUND');
    const record = trashItems[index];
    await fs.rm(path.join(trashDir, record.trashFilename), { force: true }).catch(() => {});
    if (!keepRecord) {
      trashItems.splice(index, 1);
      markHistoryGone(record.itemId || record.item?.id);
      await persistTrash();
      await persistSyncState();
    }
    return record;
  }

  async function emptyTrash() {
    const count = trashItems.length;
    for (const record of trashItems) {
      await fs.rm(path.join(trashDir, record.trashFilename), { force: true }).catch(() => {});
      markHistoryGone(record.itemId || record.item?.id);
    }
    trashItems = [];
    await persistTrash();
    if (count > 0) await persistSyncState();
    return { deleted: count };
  }

  /* 提示词收藏库 --------------------------------------------------------- */

  async function savePrompt(rawBody) {
    const body = isPlainObject(rawBody) ? rawBody : {};
    const name = asString(body.name, '').replace(/\s+/g, ' ').trim().slice(0, MAX_PROMPT_NAME);
    if (!name) throw new AppError('请填写提示词名称。', 400, 'PROMPT_NAME_REQUIRED');
    const positive = asString(body.positive, '').trim().slice(0, MAX_RERENDER_PROMPT);
    const negative = asString(body.negative, '').trim().slice(0, 8_000);
    if (!positive && !negative) {
      throw new AppError('正向与负面提示词至少要填写一项。', 400, 'PROMPT_EMPTY');
    }

    const id = asString(body.id, '').trim().slice(0, 80);
    const existing = id ? prompts.find((entry) => entry.id === id) : null;
    if (id && !existing) {
      throw new AppError('提示词收藏不存在，可能已被删除。', 404, 'PROMPT_NOT_FOUND');
    }
    if (
      prompts.some(
        (entry) => entry.id !== existing?.id && entry.name.toLowerCase() === name.toLowerCase(),
      )
    ) {
      throw new AppError(`提示词「${name}」已存在，请换一个名称。`, 409, 'PROMPT_EXISTS');
    }
    if (!existing && prompts.length >= MAX_PROMPTS) {
      throw new AppError(`提示词收藏已达上限（${MAX_PROMPTS} 条）。`, 409, 'PROMPT_LIMIT');
    }

    if (existing) {
      existing.name = name;
      existing.positive = positive;
      existing.negative = negative;
      existing.updatedAt = nowIso();
      await persistPrompts();
      return existing;
    }

    const timestamp = nowIso();
    const record = {
      id: crypto.randomUUID(),
      name,
      positive,
      negative,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    prompts.unshift(record);
    await persistPrompts();
    return record;
  }

  async function deletePrompt(id) {
    const index = prompts.findIndex((entry) => entry.id === id);
    if (index < 0) throw new AppError('提示词收藏不存在，可能已被删除。', 404, 'PROMPT_NOT_FOUND');
    const [record] = prompts.splice(index, 1);
    markPromptGone(record.id);
    await persistPrompts();
    await persistSyncState();
    return record;
  }

  /* 诊断记录 ------------------------------------------------------------- */

  async function pushNaiDiagnostic(entry) {
    naiDiagnostics.unshift(entry);
    if (naiDiagnostics.length > DIAGNOSTIC_LIMIT) naiDiagnostics.length = DIAGNOSTIC_LIMIT;
    try {
      await atomicWriteJson(diagnosticsFile, { items: naiDiagnostics });
    } catch (error) {
      console.warn(`[diagnostics] 写入诊断记录失败：${error.message}`);
    }
  }

  async function clearDiagnostics() {
    naiDiagnostics = [];
    await atomicWriteJson(diagnosticsFile, { items: [] }).catch(() => {});
  }

  /* 局域网双机同步 ------------------------------------------------------- */

  async function loadSyncState() {
    const raw = await readJsonFile(syncStateFile, null);
    syncState = normalizeSyncState(raw);
    const liveHistory = new Set(historyItems.map((item) => item.id));
    const liveTrash = new Set(trashItems.map((record) => record.itemId || record.item?.id));
    for (const id of Object.keys(syncState.historyTombstones)) {
      if (liveHistory.has(id) || liveTrash.has(id)) delete syncState.historyTombstones[id];
    }
    for (const id of Object.keys(syncState.albumTombstones)) {
      if (albums.some((album) => album.id === id)) delete syncState.albumTombstones[id];
    }
    for (const id of Object.keys(syncState.promptTombstones)) {
      if (prompts.some((prompt) => prompt.id === id)) delete syncState.promptTombstones[id];
    }
    await persistSyncState();
  }

  async function syncFileSha256(absolutePath, stat) {
    const key = path.resolve(absolutePath);
    const cached = syncFileHashCache.get(key);
    if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
      return cached.sha256;
    }
    const buffer = await fs.readFile(absolutePath);
    const sha256 = sha256Hex(buffer);
    syncFileHashCache.set(key, { size: stat.size, mtimeMs: stat.mtimeMs, sha256 });
    return sha256;
  }

  async function syncFileEntry(kind, id, filename, absolutePath, extra = {}) {
    const stat = await fs.stat(absolutePath).catch(() => null);
    if (!stat || !stat.isFile()) return null;
    const sha256 = await syncFileSha256(absolutePath, stat);
    return { kind, id, filename, size: stat.size, sha256, ...extra };
  }

  async function buildSyncSnapshot() {
    const files = [];
    for (const item of historyItems) {
      const entry = await syncFileEntry(
        'image',
        item.id,
        item.filename,
        imageAbsolutePathForItem(item),
        { relativePath: relativePathForAlbum(item.albumId, item.filename) },
      );
      if (entry) files.push(entry);
    }
    for (const record of trashItems) {
      const entry = await syncFileEntry(
        'trash',
        record.itemId || record.item?.id,
        record.filename,
        path.join(trashDir, record.trashFilename),
        { trashFilename: record.trashFilename },
      );
      if (entry) files.push(entry);
    }
    return {
      version: SNAPSHOT_VERSION,
      deviceId: syncState.deviceId,
      deviceName: getConfig().sync.deviceName,
      generatedAt: nowIso(),
      history: clone(historyItems),
      trash: clone(trashItems),
      albums: clone(albums),
      records: clone(records),
      prompts: clone(prompts),
      files,
      state: {
        orderUpdatedAt: syncState.orderUpdatedAt,
        historyTombstones: { ...syncState.historyTombstones },
        albumTombstones: { ...syncState.albumTombstones },
        promptTombstones: { ...syncState.promptTombstones },
      },
    };
  }

  async function backupLibraryFiles() {
    await fs.mkdir(syncBackupDir, { recursive: true });
    const stamp = nowIso().replace(/[:.]/g, '-');
    const directory = path.join(syncBackupDir, stamp);
    await fs.mkdir(directory, { recursive: true });
    for (const file of [historyFile, trashFile, albumsFile, recordsFile, promptsFile, syncStateFile]) {
      await fs.copyFile(file, path.join(directory, path.basename(file))).catch(() => {});
    }
    const entries = await fs.readdir(syncBackupDir, { withFileTypes: true }).catch(() => []);
    const folders = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    while (folders.length > SYNC_BACKUP_KEEP) {
      const oldest = folders.shift();
      await fs.rm(path.join(syncBackupDir, oldest), { recursive: true, force: true }).catch(() => {});
    }
    return directory;
  }

  function syncIncomingPath(kind, id) {
    return path.join(syncIncomingDir, `${kind}-${id}.bin`);
  }

  async function cleanupEmptyAlbumDirs() {
    const entries = await fs.readdir(albumsDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (!findAlbum(entry.name)) {
        await fs.rm(albumDirectory(entry.name), { recursive: true, force: true }).catch(() => {});
        continue;
      }
      await cleanupEmptyAlbumDir(entry.name);
    }
  }

  async function applySyncSnapshot(rawMerged) {
    if (!isPlainObject(rawMerged)) {
      throw new AppError('同步数据格式无效。', 400, 'SYNC_PAYLOAD_INVALID');
    }
    const incomingHistory = Array.isArray(rawMerged.history) ? rawMerged.history : [];
    const incomingTrash = Array.isArray(rawMerged.trash) ? rawMerged.trash : [];
    const incomingAlbums = Array.isArray(rawMerged.albums) ? rawMerged.albums : [];
    const incomingRecords = Array.isArray(rawMerged.records) ? rawMerged.records : [];
    const incomingPrompts = Array.isArray(rawMerged.prompts) ? rawMerged.prompts : [];

    if (
      incomingHistory.length > MAX_HISTORY * 2 ||
      incomingTrash.length > MAX_TRASH * 2 ||
      incomingAlbums.length > MAX_ALBUMS * 2 ||
      incomingRecords.length > MAX_RECORDS * 2 ||
      incomingPrompts.length > MAX_PROMPTS * 2
    ) {
      throw new AppError('同步数据条目过多，已拒绝。', 413, 'SYNC_PAYLOAD_TOO_LARGE');
    }

    const warnings = [];
    const touched = new Set();
    const desiredPaths = new Set();
    const nextHistory = [];
    const nextTrash = [];

    const backupDir = await backupLibraryFiles().catch((error) => {
      console.warn('[sync] 备份索引失败：', error.message);
      return '';
    });
    if (!backupDir) warnings.push('同步前的索引备份没有写成，若结果异常请勿继续操作。');

    const oldImagePaths = historyItems.map((item) => imageAbsolutePathForItem(item));
    const oldTrashPaths = trashItems.map((record) => path.join(trashDir, record.trashFilename));

    await fs.mkdir(syncIncomingDir, { recursive: true });
    await fs.mkdir(trashDir, { recursive: true });

    for (const raw of incomingHistory) {
      if (nextHistory.length >= MAX_HISTORY) break;
      const item = normalizeHistoryRecord({ ...raw, id: typeof raw?.id === 'string' ? raw.id : '' });
      if (!item) continue;

      const targetRelative = relativePathForAlbum(item.albumId, item.filename);
      const targetAbsolute = resolveOutputPath(targetRelative);
      const incomingFile = syncIncomingPath('image', item.id);
      const hasIncoming = await fileExists(incomingFile);
      const found = hasIncoming ? null : await findExistingOutputPath(item);

      if (!hasIncoming && !found) {
        warnings.push(`「${item.filename}」在两台设备上都不存在，已从索引移除。`);
        syncState.historyTombstones[item.id] = nowIso();
        continue;
      }

      await fs.mkdir(path.dirname(targetAbsolute), { recursive: true });
      if (hasIncoming) {
        await fs.rm(targetAbsolute, { force: true }).catch(() => {});
        await fs.rename(incomingFile, targetAbsolute);
        touched.add(item.id);
      } else if (path.resolve(found.absolutePath) !== path.resolve(targetAbsolute)) {
        if (await fileExists(targetAbsolute)) await fs.rm(targetAbsolute, { force: true }).catch(() => {});
        await fs.rename(found.absolutePath, targetAbsolute);
        touched.add(item.id);
      }
      item.relativePath = targetRelative;
      item.url = buildImageUrl(targetRelative);
      desiredPaths.add(path.resolve(targetAbsolute));
      nextHistory.push(item);
    }

    for (const id of Object.keys(syncState.historyTombstones)) {
      if (nextHistory.some((item) => item.id === id)) delete syncState.historyTombstones[id];
    }

    for (const raw of incomingTrash) {
      if (nextTrash.length >= MAX_TRASH) {
        const overflowId = asString(raw?.itemId) || asString(raw?.item?.id);
        if (overflowId) {
          syncState.historyTombstones[overflowId] = nowIso();
          const stale = path.join(trashDir, path.basename(asString(raw?.trashFilename, '')));
          if (raw?.trashFilename) await fs.rm(stale, { force: true }).catch(() => {});
        }
        continue;
      }
      const record = normalizeTrashRecord(raw);
      if (!record) continue;
      const target = path.join(trashDir, record.trashFilename);
      const incomingFile = syncIncomingPath('trash', record.itemId);

      if (!(await fileExists(target))) {
        if (await fileExists(incomingFile)) {
          await fs.rename(incomingFile, target);
        } else {
          const found = await findExistingOutputPath(record.item);
          if (found) {
            await fs.mkdir(trashDir, { recursive: true });
            await fs.rename(found.absolutePath, target);
            await removeMetadataSidecarForImage(found.absolutePath);
          } else {
            warnings.push(`回收站里的「${record.filename}」两台设备都没有文件，已永久移除。`);
            syncState.historyTombstones[record.itemId] = nowIso();
            continue;
          }
        }
      }
      desiredPaths.add(path.resolve(target));
      nextTrash.push(record);
    }

    for (const absolute of [...oldImagePaths, ...oldTrashPaths]) {
      if (!absolute || desiredPaths.has(path.resolve(absolute))) continue;
      if (!(await fileExists(absolute))) continue;
      await fs.rm(absolute, { force: true }).catch(() => {});
      await removeMetadataSidecarForImage(absolute);
    }

    albums = normalizeAlbumList(incomingAlbums);
    records = normalizeRecordList(incomingRecords);
    prompts = normalizePromptList(incomingPrompts);
    historyItems = nextHistory;
    trashItems = nextTrash;

    const state = isPlainObject(rawMerged.state) ? rawMerged.state : {};
    const orderUpdatedAt = new Date(asString(state.orderUpdatedAt, ''));
    if (!Number.isNaN(orderUpdatedAt.getTime())) {
      syncState.orderUpdatedAt = orderUpdatedAt.toISOString();
    }
    syncState.historyTombstones = sanitizeTombstoneTable(state.historyTombstones);
    syncState.albumTombstones = sanitizeTombstoneTable(state.albumTombstones);
    syncState.promptTombstones = sanitizeTombstoneTable(state.promptTombstones);

    const knownIds = new Set(historyItems.map((item) => item.id));
    for (const album of albums) {
      if (album.coverId && !knownIds.has(album.coverId)) album.coverId = '';
    }

    await persistHistory();
    await persistTrash();
    await persistAlbums();
    await persistRecords();
    await persistPrompts();
    await persistSyncState();

    for (const id of touched) {
      const item = historyItems.find((entry) => entry.id === id);
      if (!item) continue;
      try {
        await attachMetadataForItem(item);
      } catch (error) {
        console.warn(`[sync] 重写元数据失败 ${item.filename}：${error.message}`);
      }
    }

    await cleanupEmptyAlbumDirs();
    await fs.rm(syncIncomingDir, { recursive: true, force: true }).catch(() => {});
    await fs.mkdir(syncIncomingDir, { recursive: true }).catch(() => {});

    return {
      history: historyItems.length,
      trash: trashItems.length,
      albums: albums.length,
      records: records.length,
      prompts: prompts.length,
      movedFiles: touched.size,
      warnings,
    };
  }

  function syncAuthHeaders() {
    return { Authorization: `Bearer ${getConfig().sync.token}` };
  }

  function normalizePeerUrl(raw) {
    const text = asString(raw, '').trim();
    if (!text) return '';
    let value = text;
    if (!/^https?:\/\//i.test(value)) value = `http://${value}`;
    let parsed;
    try {
      parsed = new URL(value);
    } catch {
      throw new AppError('同步地址格式不正确，应形如 192.168.1.5:3801。', 400, 'SYNC_PEER_INVALID');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new AppError('同步地址必须使用 http。', 400, 'SYNC_PEER_INVALID');
    }
    if (!parsed.port) parsed.port = String(getConfig().sync.port);
    return `${parsed.protocol}//${parsed.host}`;
  }

  function describeSyncError(error, peerUrl) {
    if (error?.response?.status === 401) {
      return new AppError(
        `口令不一致：请确认两台设备填写的是同一个同步口令（${peerUrl}）。`,
        401,
        'SYNC_UNAUTHORIZED',
      );
    }
    if (error?.code === 'ECONNREFUSED') {
      return new AppError(`连不上 ${peerUrl}：对方没开同步，或地址/端口不对。`, 502, 'SYNC_UNREACHABLE');
    }
    if (error?.code === 'ETIMEDOUT' || error?.code === 'ECONNABORTED') {
      return new AppError(`连接 ${peerUrl} 超时，请确认两台设备在同一 Wi-Fi。`, 504, 'SYNC_TIMEOUT');
    }
    if (error?.response?.status && error?.response?.data?.error) {
      return new AppError(`对方拒绝：${error.response.data.error}`, 502, 'SYNC_PEER_ERROR');
    }
    return error;
  }

  async function fetchPeerSnapshot(peerUrl) {
    const response = await axios.get(`${peerUrl}/sync/snapshot`, {
      headers: syncAuthHeaders(),
      timeout: 30_000,
      maxContentLength: SYNC_SNAPSHOT_LIMIT,
    });
    const snapshot = response.data;
    if (!isPlainObject(snapshot) || !Array.isArray(snapshot.history)) {
      throw new AppError('对方返回的同步数据无法识别。', 502, 'SYNC_PEER_INVALID');
    }
    return snapshot;
  }

  async function fetchPeerFile(peerUrl, file) {
    const query = new URLSearchParams({ kind: file.kind });
    const response = await axios.get(`${peerUrl}/sync/file/${encodeURIComponent(file.id)}?${query}`, {
      headers: syncAuthHeaders(),
      responseType: 'arraybuffer',
      timeout: 120_000,
      maxContentLength: SYNC_FILE_LIMIT,
      maxBodyLength: SYNC_FILE_LIMIT,
    });
    const buffer = Buffer.from(response.data);
    const digest = sha256Hex(buffer);
    if (file.sha256 && digest !== file.sha256) {
      throw new AppError(`「${file.filename}」下载后校验失败，请重试。`, 502, 'SYNC_FILE_CORRUPT');
    }
    const target = syncIncomingPath(file.kind, file.id);
    await fs.mkdir(syncIncomingDir, { recursive: true });
    await fs.writeFile(target, buffer);
    return target;
  }

  async function pushPeerFile(peerUrl, file) {
    let localPath = '';
    if (file.kind === 'trash') {
      const record = trashItems.find((entry) => (entry.itemId || entry.item?.id) === file.id);
      const name = record?.trashFilename || file.trashFilename;
      if (name) localPath = path.join(trashDir, name);
    } else {
      localPath = imageAbsolutePathForItem(
        historyItems.find((item) => item.id === file.id) || file,
      );
    }
    if (!localPath || !(await fileExists(localPath))) {
      throw new AppError(`本机找不到「${file.filename}」，本次同步已停止。`, 500, 'SYNC_FILE_MISSING');
    }
    const buffer = await fs.readFile(localPath);
    const query = new URLSearchParams({ kind: file.kind, filename: file.filename });
    await axios.put(`${peerUrl}/sync/file/${encodeURIComponent(file.id)}?${query}`, buffer, {
      headers: {
        ...syncAuthHeaders(),
        'Content-Type': 'application/octet-stream',
        'x-sha256': file.sha256 || sha256Hex(buffer),
      },
      timeout: 120_000,
      maxBodyLength: SYNC_FILE_LIMIT,
      maxContentLength: SYNC_FILE_LIMIT,
    });
  }

  async function pushPeerApply(peerUrl, snapshot) {
    await axios.post(`${peerUrl}/sync/apply`, snapshot, {
      headers: syncAuthHeaders(),
      timeout: 180_000,
      maxBodyLength: SYNC_SNAPSHOT_LIMIT,
      maxContentLength: SYNC_SNAPSHOT_LIMIT,
    });
  }

  async function runLibrarySync(rawPeerUrl) {
    if (syncRunning) throw new AppError('同步正在进行中，请稍候。', 409, 'SYNC_BUSY');
    const cfg = getConfig();
    const peerUrl = normalizePeerUrl(rawPeerUrl || cfg.sync.lastPeerUrl);
    if (!peerUrl) throw new AppError('请先填写另一台设备的同步地址。', 400, 'SYNC_PEER_REQUIRED');
    if (!cfg.sync.token || cfg.sync.token.length < 6) {
      throw new AppError('同步口令太短，请在设置里重新生成。', 400, 'SYNC_TOKEN_INVALID');
    }

    syncRunning = true;
    syncProgress = { phase: 'prepare', message: '正在读取本机资料…', startedAt: Date.now() };
    try {
      const remoteSnapshot = await fetchPeerSnapshot(peerUrl).catch((error) => {
        throw describeSyncError(error, peerUrl);
      });
      syncProgress = { ...syncProgress, phase: 'merge', message: '正在比对两边的作品…' };
      const localSnapshot = await buildSyncSnapshot();
      const merged = mergeSnapshots(localSnapshot, remoteSnapshot);

      if (merged.download.length > SYNC_MAX_FILES_PER_ROUND) {
        throw new AppError(
          `这次需要接收 ${merged.download.length} 个文件，超过单轮上限，请分批同步。`,
          413,
          'SYNC_TOO_MANY_FILES',
        );
      }

      syncProgress = {
        ...syncProgress,
        phase: 'download',
        message: `正在接收 ${merged.download.length} 个文件…`,
      };
      for (const file of merged.download) {
        await fetchPeerFile(peerUrl, file).catch((error) => {
          throw describeSyncError(error, peerUrl);
        });
      }

      syncProgress = { ...syncProgress, phase: 'apply', message: '正在整理本机资料…' };
      const applied = await applySyncSnapshot(merged.snapshot);

      syncProgress = {
        ...syncProgress,
        phase: 'upload',
        message: `正在发送 ${merged.upload.length} 个文件…`,
      };
      for (const file of merged.upload) {
        await pushPeerFile(peerUrl, file).catch((error) => {
          throw describeSyncError(error, peerUrl);
        });
      }

      syncProgress = { ...syncProgress, phase: 'peer', message: '正在更新另一台设备…' };
      await pushPeerApply(peerUrl, merged.snapshot).catch((error) => {
        throw describeSyncError(error, peerUrl);
      });

      const currentCfg = getConfig();
      const updatedCfg = normalizeConfig({
        ...currentCfg,
        sync: { ...currentCfg.sync, lastPeerUrl: peerUrl, lastSyncAt: nowIso() },
      });
      await saveConfigDirect(updatedCfg);

      syncProgress = { ...syncProgress, phase: 'done', message: '同步完成。' };
      return {
        peerUrl,
        peerDeviceName: asString(remoteSnapshot.deviceName, ''),
        ...merged.stats,
        warnings: merged.warnings,
        downloaded: merged.download.length,
        uploaded: merged.upload.length,
        applied,
      };
    } finally {
      syncRunning = false;
    }
  }

  function syncTokenMatches(headerValue) {
    const expected = `Bearer ${getConfig().sync.token}`;
    const actual = asString(headerValue, '');
    if (actual.length !== expected.length) return false;
    return crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
  }

  function createSyncApp() {
    const syncApp = express();
    syncApp.disable('x-powered-by');
    const asyncRoute = (handler) => (req, res, next) =>
      Promise.resolve(handler(req, res, next)).catch(next);

    syncApp.use((req, res, next) => {
      if (!syncTokenMatches(req.get('authorization'))) {
        res.status(401).json({ error: '同步口令不正确。' });
        return;
      }
      next();
    });

    syncApp.get('/sync/ping', (req, res) => {
      res.json({
        ok: true,
        version: appVersion,
        deviceName: getConfig().sync.deviceName,
        protocol: SNAPSHOT_VERSION,
      });
    });

    syncApp.get(
      '/sync/snapshot',
      asyncRoute(async (req, res) => {
        res.json(await buildSyncSnapshot());
      }),
    );

    syncApp.get(
      '/sync/file/:id',
      asyncRoute(async (req, res) => {
        const id = asString(req.params.id, '');
        const kind = req.query.kind === 'trash' ? 'trash' : 'image';
        let absolute = '';
        if (kind === 'trash') {
          const record = trashItems.find((entry) => (entry.itemId || entry.item?.id) === id);
          if (record) absolute = path.join(trashDir, record.trashFilename);
        } else {
          const item = historyItems.find((entry) => entry.id === id);
          if (item) absolute = imageAbsolutePathForItem(item);
        }
        if (!absolute || !(await fileExists(absolute))) {
          throw new AppError('这台设备上没有这个文件。', 404, 'SYNC_FILE_NOT_FOUND');
        }
        const stat = await fs.stat(absolute);
        const sha256 = await syncFileSha256(absolute, stat);
        res.setHeader('Content-Type', 'image/png');
        res.setHeader('x-sha256', sha256);
        res.send(await fs.readFile(absolute));
      }),
    );

    syncApp.put(
      '/sync/file/:id',
      express.raw({ type: () => true, limit: '64mb' }),
      asyncRoute(async (req, res) => {
        const id = asString(req.params.id, '');
        const kind = req.query.kind === 'trash' ? 'trash' : 'image';
        if (!/^[a-z0-9][a-z0-9_-]{7,79}$/i.test(id)) {
          throw new AppError('文件 ID 无效。', 400, 'SYNC_ID_INVALID');
        }
        const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        if (body.length === 0) throw new AppError('收到的文件为空。', 400, 'SYNC_FILE_EMPTY');
        if (body.length > SYNC_FILE_LIMIT) {
          throw new AppError('文件超过大小上限。', 413, 'SYNC_FILE_TOO_LARGE');
        }
        const expected = asString(req.get('x-sha256'), '');
        if (expected && sha256Hex(body) !== expected) {
          throw new AppError('文件校验失败，请重试。', 400, 'SYNC_FILE_CORRUPT');
        }
        await fs.mkdir(syncIncomingDir, { recursive: true });
        await fs.writeFile(syncIncomingPath(kind, id), body);
        res.json({ ok: true, bytes: body.length });
      }),
    );

    syncApp.post(
      '/sync/apply',
      express.json({ limit: '8mb' }),
      asyncRoute(async (req, res) => {
        const result = await applySyncSnapshot(req.body);
        res.json({ ok: true, ...result });
      }),
    );

    syncApp.use((req, res) => res.status(404).json({ error: '未知的同步接口。' }));
    syncApp.use((error, req, res, next) => {
      if (res.headersSent) {
        next(error);
        return;
      }
      const status = error instanceof AppError ? error.status : 500;
      res.status(status).json({ error: error?.message || '同步请求失败。' });
    });
    return syncApp;
  }

  function stopSyncServer() {
    if (syncServerHandle) {
      try {
        syncServerHandle.close();
      } catch (error) {
        console.warn('[sync] 关闭同步端口失败：', error.message);
      }
      syncServerHandle = null;
    }
  }

  function startSyncServer() {
    stopSyncServer();
    syncServerError = '';
    const settings = getConfig().sync;
    if (!settings.enabled) return;

    const syncApp = createSyncApp();
    const server = syncApp.listen(settings.port, '0.0.0.0', () => {
      syncServerHandle = server;
      console.log(`[sync] 同步端口已打开：0.0.0.0:${settings.port}（需要口令）`);
    });
    server.on('error', (error) => {
      syncServerError =
        error.code === 'EADDRINUSE'
          ? `同步端口 ${settings.port} 被占用，请换一个端口。`
          : `同步服务启动失败：${error.message}`;
      console.error(`[sync] ${syncServerError}`);
      try {
        server.close();
      } catch {
        // ignore
      }
    });
  }

  function localAddresses() {
    const result = [];
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
      for (const info of interfaces[name] || []) {
        if (info.family === 'IPv4' && !info.internal) result.push(info.address);
      }
    }
    return result;
  }

  function syncStatus() {
    const settings = getConfig().sync;
    return {
      enabled: settings.enabled,
      port: settings.port,
      token: settings.token,
      deviceName: settings.deviceName,
      lastPeerUrl: settings.lastPeerUrl,
      lastSyncAt: settings.lastSyncAt,
      running: syncRunning,
      progress: syncRunning ? syncProgress : null,
      serverError: syncServerError,
      addresses: localAddresses(),
    };
  }

  async function peerCheck(rawPeerUrl) {
    const peerUrl = normalizePeerUrl(rawPeerUrl);
    if (!peerUrl) throw new AppError('请先填写另一台设备的地址。', 400, 'SYNC_PEER_REQUIRED');
    let payload;
    try {
      const response = await axios.get(`${peerUrl}/sync/ping`, {
        headers: syncAuthHeaders(),
        timeout: 8_000,
      });
      payload = response.data;
    } catch (error) {
      throw describeSyncError(error, peerUrl);
    }
    return {
      ok: true,
      peerUrl,
      deviceName: asString(payload?.deviceName, ''),
      version: asString(payload?.version, ''),
      protocol: payload?.protocol,
    };
  }

  /* 初始化恢复 ----------------------------------------------------------- */

  async function init() {
    await fs.mkdir(albumsDir, { recursive: true });
    await fs.mkdir(trashDir, { recursive: true });
    await fs.mkdir(syncIncomingDir, { recursive: true });

    const rawAlbums = await readJsonFile(albumsFile, []);
    const albumRows = Array.isArray(rawAlbums)
      ? rawAlbums
      : Array.isArray(rawAlbums?.albums)
        ? rawAlbums.albums
        : [];
    albums = normalizeAlbumList(albumRows);
    await atomicWriteJson(albumsFile, albums);

    const rawTrash = await readJsonFile(trashFile, []);
    const trashRows = normalizeTrashList(rawTrash);
    const keptTrash = [];
    for (const record of trashRows) {
      if (await fileExists(path.join(trashDir, record.trashFilename))) keptTrash.push(record);
    }
    trashItems = keptTrash;
    await atomicWriteJson(trashFile, trashItems);

    const rawPrompts = await readJsonFile(promptsFile, []);
    prompts = normalizePromptList(rawPrompts);
    await atomicWriteJson(promptsFile, prompts);

    const rawHistory = await readJsonFile(historyFile, []);
    const rows = Array.isArray(rawHistory)
      ? rawHistory
      : Array.isArray(rawHistory?.items)
        ? rawHistory.items
        : [];

    const rawRecords = await readJsonFile(recordsFile, []);
    records = normalizeRecordList(rawRecords);

    const rawDiag = await readJsonFile(diagnosticsFile, { items: [] });
    naiDiagnostics = Array.isArray(rawDiag?.items) ? rawDiag.items.slice(0, DIAGNOSTIC_LIMIT) : [];

    const restored = [];
    for (const row of rows) {
      const record = normalizeHistoryRecord(row);
      if (!record) continue;

      const candidates = [
        ...new Set([
          record.relativePath,
          relativePathForAlbum(record.albumId, record.filename),
          record.filename,
        ]),
      ];
      let found = '';
      for (const candidate of candidates) {
        if (!normalizeRelativePath(candidate, record.filename)) continue;
        if (await fileExists(resolveOutputPath(candidate))) {
          found = candidate;
          break;
        }
      }
      if (!found) continue;

      const foundAlbumId = historyItemAlbumId(found);
      record.relativePath = found;
      record.url = buildImageUrl(found);
      record.albumId = foundAlbumId && findAlbum(foundAlbumId) ? foundAlbumId : null;
      restored.push(record);
    }

    historyItems = restored.slice(0, MAX_HISTORY);
    await migrateHistoryRecords();

    let coversChanged = false;
    const knownIds = new Set(historyItems.map((item) => item.id));
    for (const album of albums) {
      if (album.coverId && !knownIds.has(album.coverId)) {
        album.coverId = '';
        coversChanged = true;
      }
    }
    if (coversChanged) await atomicWriteJson(albumsFile, albums);

    await loadSyncState();
  }

  return {
    trashDir,
    init,
    listHistory: () => clone(historyItems).filter((item) => OUTPUT_FILENAME_RE.test(item.filename)),
    findHistoryItem: (id) => historyItems.find((entry) => entry.id === id) || null,
    findExistingOutputPath,
    resolveOutputPath,
    relativePathForAlbum,
    normalizeRelativePath,
    resolveTargetAlbumId,
    makeOutputFilename,
    makeHistoryRecord,
    addHistoryRecord,
    saveComposedImageToGallery,
    reorderHistoryItems,
    moveHistoryItemToAlbum,
    moveHistoryItemsToAlbum,
    deleteHistoryItem,
    batchTrashHistoryItems,

    publicRecordList,
    publicRecord,
    findRecordById,
    findRecordByText,
    createRecordWithVariant,
    appendRecordVariant,
    updateRecordVariant,
    ensureRecordForHistoryItem,
    persistRecords,
    persistHistory,

    publicAlbumList,
    findAlbum,
    createAlbum,
    renameAlbum,
    setAlbumCover,
    deleteAlbum,

    publicTrashList,
    restoreTrashItem,
    deleteTrashItem,
    emptyTrash,

    listPrompts: () => clone(prompts),
    savePrompt,
    deletePrompt,

    getMetadataSnapshot,
    attachMetadataForItem,
    syncMetadataBatch,
    buildMetadataArchive,
    buildImagesArchive,

    listDiagnostics: () => ({ items: clone(naiDiagnostics), limit: DIAGNOSTIC_LIMIT }),
    pushNaiDiagnostic,
    clearDiagnostics,

    startSyncServer,
    stopSyncServer,
    syncStatus,
    peerCheck,
    runLibrarySync,
  };
}

module.exports = {
  MAX_HISTORY,
  MAX_INPUT_CHARS,
  MAX_RERENDER_PROMPT,
  OUTPUT_FILENAME_RE,
  cleanRecordTitle,
  fallbackRecordTitle,
  makeOutputFilename,
  createGalleryStore,
};
