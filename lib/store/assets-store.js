'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const crypto = require('node:crypto');
const { promptTags, dedupeTags } = require('../prompts/tags');
const { stripDataUrlPrefix } = require('../nai/reference');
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
 * 图文角色库（data/characters.json）与参考图资产柜（data/references/）管理（v3.0）。
 *
 * 1. 参考图资产柜：持久化常用 Character / Style / Outfit 参考图到磁盘，按 SHA-256 防重；
 *    生图时后端直接从本地加载图片字节组装给 NovelAI，避免每次请求上传大体积 Base64。
 * 2. 图文双锚定角色库：每个角色可存固定外貌 Tags、多套服装 Tags，并可直接绑定
 *    「角色定妆参考图（Character Reference）」与每套服装的「服装参考图（V5 Outfit Reference）」。
 */

const MAX_CHARACTER_LIBRARY = 200;
const MAX_OUTFITS_PER_CHARACTER = 20;
const MAX_REFERENCE_ASSETS = 150;
const MAX_REFERENCE_BYTES = 24 * 1024 * 1024;
const EXPORT_CHARACTERS_KIND = 'nai-atelier/characters';

const VALID_REF_MODES = new Set(['character&style', 'character', 'style', 'outfit']);
const VALID_GENDERS = new Set(['1girl', '1boy', 'other', '']);

function detectImageExtension(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'png';
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'jpg';
  }
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    return 'webp';
  }
  return null;
}

function normalizeOutfit(raw, index = 0) {
  if (!isPlainObject(raw)) return null;
  const name = asString(raw.name, '').trim().slice(0, 50) || `服装 ${index + 1}`;
  const tags = asString(raw.tags ?? raw.prompt ?? raw.costume, '').trim().slice(0, 2_500);
  const referenceAssetId = asString(
    raw.referenceAssetId ?? raw.outfitRefAssetId,
    '',
  )
    .trim()
    .slice(0, 80);
  if (!tags && !referenceAssetId && !raw.name) return null;
  return {
    id: asString(raw.id, '').trim().slice(0, 80) || `outfit-${crypto.randomUUID()}`,
    name,
    tags,
    referenceAssetId,
  };
}

function mapLegacyGender(rawGender) {
  const val = asString(rawGender, '').trim().toLowerCase();
  if (VALID_GENDERS.has(val)) return val;
  if (val === 'girl' || val === 'female') return '1girl';
  if (val === 'boy' || val === 'male') return '1boy';
  if (val) return 'other';
  return '';
}

function normalizeLibraryCharacter(raw) {
  if (!isPlainObject(raw)) return null;
  const name = asString(raw.name, '').trim().slice(0, 60);
  if (!name) return null;

  const aliases = (Array.isArray(raw.aliases) ? raw.aliases : [])
    .map((item) => asString(item, '').trim().slice(0, 40))
    .filter(Boolean)
    .slice(0, 12);

  const outfits = (Array.isArray(raw.outfits) ? raw.outfits : [])
    .map((item, idx) => normalizeOutfit(item, idx))
    .filter(Boolean)
    .slice(0, MAX_OUTFITS_PER_CHARACTER);

  const centerRaw = isPlainObject(raw.defaultCenter) ? raw.defaultCenter : null;
  const hasCenter =
    centerRaw && (Number.isFinite(Number(centerRaw.x)) || Number.isFinite(Number(centerRaw.y)));

  const created = new Date(asString(raw.createdAt, ''));
  const updated = new Date(asString(raw.updatedAt, ''));
  const createdAt = Number.isNaN(created.getTime()) ? nowIso() : created.toISOString();

  return {
    id: asString(raw.id, '').trim().slice(0, 80) || `char-${crypto.randomUUID()}`,
    name,
    aliases,
    gender: mapLegacyGender(raw.gender ?? raw.type),
    danbooruTag: asString(raw.danbooruTag ?? raw.danbooru, '').trim().slice(0, 160),
    appearance: asString(
      raw.appearance ?? raw.appearanceTags ?? raw.appear ?? raw.prompt,
      '',
    )
      .trim()
      .slice(0, 4_000),
    negativeTags: asString(raw.negativeTags ?? raw.uc, '').trim().slice(0, 2_000),
    defaultCenter: hasCenter
      ? {
          x: Math.round(clampNumber(centerRaw.x, 0.5, 0, 1) * 1000) / 1000,
          y: Math.round(clampNumber(centerRaw.y, 0.5, 0, 1) * 1000) / 1000,
        }
      : null,
    referenceAssetId: asString(
      raw.referenceAssetId ?? raw.characterRefAssetId,
      '',
    )
      .trim()
      .slice(0, 80),
    preferSameOutfit: Boolean(raw.preferSameOutfit),
    referenceStrength: Math.round(clampNumber(raw.referenceStrength, 1, 0, 5) * 100) / 100,
    outfits,
    notes: asString(raw.notes, '').trim().slice(0, 1_000),
    createdAt,
    updatedAt: Number.isNaN(updated.getTime()) ? createdAt : updated.toISOString(),
  };
}

function normalizeReferenceAssetMeta(raw) {
  if (!isPlainObject(raw)) return null;
  const id = asString(raw.id, '').trim().slice(0, 80);
  const filename = path.basename(asString(raw.filename, '').trim());
  if (!id || !/^[a-z0-9._-]+\.(png|jpe?g|webp)$/i.test(filename)) return null;

  const rawMode = asString(raw.mode, 'character&style').trim().toLowerCase();
  const mode = VALID_REF_MODES.has(rawMode) ? rawMode : 'character&style';
  const created = new Date(asString(raw.createdAt, ''));
  const createdAt = Number.isNaN(created.getTime()) ? nowIso() : created.toISOString();

  return {
    id,
    name: asString(raw.name, '').trim().slice(0, 80) || '未命名参考图',
    mode,
    preferSameOutfit:
      typeof raw.preferSameOutfit === 'boolean' ? raw.preferSameOutfit : mode !== 'character',
    defaultStrength: Math.round(clampNumber(raw.defaultStrength, 1, 0, 5) * 100) / 100,
    width: clampInt(raw.width, 0, 0, 8192),
    height: clampInt(raw.height, 0, 0, 8192),
    bytes: clampInt(raw.bytes, 0, 0, MAX_REFERENCE_BYTES),
    sha256: asString(raw.sha256, '').trim().slice(0, 64),
    filename,
    url: `/reference-files/${encodeURIComponent(filename)}`,
    createdAt,
  };
}

/**
 * 把角色库中的角色（及可选选中的服装 + 本次画面补充动作）编译成可直接喂给 compilePrompt 的角色项。
 */
function buildCharacterSlotFromLibrary(character, { outfitId = '', extraPrompt = '', center = null } = {}) {
  const outfit = outfitId
    ? character.outfits.find((item) => item.id === outfitId) || null
    : character.outfits[0] || null;

  const tags = dedupeTags([
    ...promptTags(character.gender),
    ...promptTags(character.danbooruTag),
    ...promptTags(character.appearance),
    ...promptTags(outfit ? outfit.tags : ''),
    ...promptTags(extraPrompt),
  ]);

  return {
    characterId: character.id,
    outfitId: outfit ? outfit.id : '',
    name: character.name,
    prompt: tags.join(', '),
    uc: character.negativeTags || '',
    center: center || character.defaultCenter || null,
    referenceAssetId: character.referenceAssetId || '',
    outfitReferenceAssetId: outfit?.referenceAssetId || '',
    preferSameOutfit: character.preferSameOutfit,
    referenceStrength: character.referenceStrength,
  };
}

function createAssetsStore({ dataDir, queueWrite }) {
  const charactersFile = path.join(dataDir, 'characters.json');
  const referencesDir = path.join(dataDir, 'references');
  const referencesIndexFile = path.join(referencesDir, 'index.json');

  let characters = [];
  let referenceAssets = [];

  async function persistCharacters() {
    const snapshot = { version: 1, characters: clone(characters) };
    await queueWrite(() => atomicWriteJson(charactersFile, snapshot));
  }

  async function persistReferences() {
    const snapshot = { version: 1, items: clone(referenceAssets) };
    await queueWrite(() => atomicWriteJson(referencesIndexFile, snapshot));
  }

  async function init() {
    await fs.mkdir(referencesDir, { recursive: true });

    const rawChars = await readJsonFile(charactersFile, { characters: [] });
    const charRows = Array.isArray(rawChars)
      ? rawChars
      : Array.isArray(rawChars?.characters)
        ? rawChars.characters
        : [];
    const seenChars = new Set();
    characters = [];
    for (const row of charRows) {
      const item = normalizeLibraryCharacter(row);
      if (!item || seenChars.has(item.id)) continue;
      seenChars.add(item.id);
      characters.push(item);
      if (characters.length >= MAX_CHARACTER_LIBRARY) break;
    }

    const rawRefs = await readJsonFile(referencesIndexFile, { items: [] });
    const refRows = Array.isArray(rawRefs)
      ? rawRefs
      : Array.isArray(rawRefs?.items)
        ? rawRefs.items
        : [];
    const keptRefs = [];
    const seenRefs = new Set();
    for (const row of refRows) {
      const meta = normalizeReferenceAssetMeta(row);
      if (!meta || seenRefs.has(meta.id)) continue;
      if (await fileExists(path.join(referencesDir, meta.filename))) {
        seenRefs.add(meta.id);
        keptRefs.push(meta);
      }
      if (keptRefs.length >= MAX_REFERENCE_ASSETS) break;
    }
    referenceAssets = keptRefs;
  }

  /* 角色库 CRUD ----------------------------------------------------------- */

  function listCharacters() {
    return clone(characters);
  }

  function findCharacter(idOrName) {
    const key = asString(idOrName, '').trim();
    if (!key) return null;
    const byId = characters.find((item) => item.id === key);
    if (byId) return clone(byId);
    const lower = key.toLowerCase();
    const byName = characters.find(
      (item) =>
        item.name.toLowerCase() === lower ||
        item.aliases.some((alias) => alias.toLowerCase() === lower),
    );
    return byName ? clone(byName) : null;
  }

  async function saveCharacter(rawBody) {
    if (!isPlainObject(rawBody)) {
      throw new AppError('角色数据格式无效。', 400, 'CHARACTER_INVALID');
    }
    const name = asString(rawBody.name, '').trim().slice(0, 60);
    if (!name) {
      throw new AppError('请填写角色名称。', 400, 'CHARACTER_NAME_REQUIRED');
    }

    const id = asString(rawBody.id, '').trim().slice(0, 80);
    const existingIndex = id ? characters.findIndex((item) => item.id === id) : -1;
    if (
      characters.some(
        (item, idx) => idx !== existingIndex && item.name.toLowerCase() === name.toLowerCase(),
      )
    ) {
      throw new AppError(`已存在同名角色「${name}」，请换一个名称。`, 409, 'CHARACTER_EXISTS');
    }

    if (existingIndex < 0 && characters.length >= MAX_CHARACTER_LIBRARY) {
      throw new AppError(`角色库已达到上限（${MAX_CHARACTER_LIBRARY} 个）。`, 409, 'CHARACTER_LIMIT');
    }

    const existing = existingIndex >= 0 ? characters[existingIndex] : null;
    const normalized = normalizeLibraryCharacter({
      ...(existing || {}),
      ...rawBody,
      id: existing ? existing.id : `char-${crypto.randomUUID()}`,
      createdAt: existing ? existing.createdAt : nowIso(),
      updatedAt: nowIso(),
    });
    if (!normalized) {
      throw new AppError('角色数据不完整。', 400, 'CHARACTER_INVALID');
    }

    if (existingIndex >= 0) {
      characters[existingIndex] = normalized;
    } else {
      characters.unshift(normalized);
    }
    await persistCharacters();
    return clone(normalized);
  }

  async function deleteCharacter(id) {
    const index = characters.findIndex((item) => item.id === id);
    if (index < 0) {
      throw new AppError('没有找到该角色。', 404, 'CHARACTER_NOT_FOUND');
    }
    const [removed] = characters.splice(index, 1);
    await persistCharacters();
    return clone(removed);
  }

  function exportCharactersJson() {
    const payload = {
      app: 'nai-atelier',
      kind: EXPORT_CHARACTERS_KIND,
      version: 1,
      exportedAt: nowIso(),
      characters: characters.map((item) => ({
        name: item.name,
        aliases: item.aliases,
        gender: item.gender,
        danbooruTag: item.danbooruTag,
        appearance: item.appearance,
        negativeTags: item.negativeTags,
        defaultCenter: item.defaultCenter,
        outfits: item.outfits.map((outfit) => ({ name: outfit.name, tags: outfit.tags })),
        notes: item.notes,
      })),
    };
    return `${JSON.stringify(payload, null, 2)}\n`;
  }

  async function importCharactersJson(text) {
    let parsed;
    try {
      parsed = JSON.parse(String(text || '').replace(/^\uFEFF/, ''));
    } catch (error) {
      throw new AppError(`角色库 JSON 解析失败：${error.message}`, 400, 'CHARACTER_IMPORT_INVALID');
    }

    let list = null;
    if (Array.isArray(parsed)) list = parsed;
    else if (isPlainObject(parsed) && Array.isArray(parsed.characters)) list = parsed.characters;
    else if (isPlainObject(parsed) && isPlainObject(parsed.data) && Array.isArray(parsed.data.characters)) {
      list = parsed.data.characters;
    } else if (isPlainObject(parsed) && typeof parsed.name === 'string') {
      list = [parsed];
    }
    if (!list || list.length === 0) {
      throw new AppError('文件中没有可导入的角色列表。', 400, 'CHARACTER_IMPORT_EMPTY');
    }

    const usedNames = new Set(characters.map((item) => item.name.toLowerCase()));
    const added = [];
    for (const raw of list.slice(0, MAX_CHARACTER_LIBRARY)) {
      if (characters.length >= MAX_CHARACTER_LIBRARY) break;
      const base = normalizeLibraryCharacter({
        ...raw,
        id: '',
        referenceAssetId: '',
        outfits: Array.isArray(raw?.outfits)
          ? raw.outfits.map((o) => (typeof o === 'string' ? { name: '服装', tags: o } : { ...o, referenceAssetId: '' }))
          : [],
      });
      if (!base) continue;

      let candidateName = base.name;
      let suffix = 2;
      while (usedNames.has(candidateName.toLowerCase())) {
        candidateName = `${base.name} (${suffix})`.slice(0, 60);
        suffix += 1;
      }
      usedNames.add(candidateName.toLowerCase());
      const entry = {
        ...base,
        id: `char-${crypto.randomUUID()}`,
        name: candidateName,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
      characters.push(entry);
      added.push(entry.name);
    }

    if (added.length > 0) await persistCharacters();
    return {
      added: added.length,
      skipped: Math.max(0, list.length - added.length),
      names: added,
      characters: listCharacters(),
    };
  }

  /* 参考图资产柜 CRUD ----------------------------------------------------- */

  function listReferences() {
    return clone(referenceAssets);
  }

  function findReference(id) {
    const found = referenceAssets.find((item) => item.id === id);
    return found ? clone(found) : null;
  }

  async function saveReferenceFromBuffer(buffer, meta = {}) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw new AppError('参考图内容为空。', 400, 'REFERENCE_EMPTY');
    }
    if (buffer.length > MAX_REFERENCE_BYTES) {
      throw new AppError('参考图文件超过 24MB 上限。', 413, 'REFERENCE_TOO_LARGE');
    }
    const ext = detectImageExtension(buffer);
    if (!ext) {
      throw new AppError('参考图仅支持 PNG、JPEG 或 WebP 格式。', 400, 'REFERENCE_FORMAT_INVALID');
    }

    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const existing = referenceAssets.find((item) => item.sha256 === sha256);
    if (existing) {
      if (meta.name) existing.name = asString(meta.name, existing.name).trim().slice(0, 80);
      if (meta.mode && VALID_REF_MODES.has(meta.mode)) existing.mode = meta.mode;
      if (typeof meta.preferSameOutfit === 'boolean') existing.preferSameOutfit = meta.preferSameOutfit;
      await persistReferences();
      return clone(existing);
    }

    if (referenceAssets.length >= MAX_REFERENCE_ASSETS) {
      throw new AppError(`参考图资产柜已满（上限 ${MAX_REFERENCE_ASSETS} 张），请先清理旧参考图。`, 409, 'REFERENCE_LIMIT');
    }

    const id = `ref-${crypto.randomUUID()}`;
    const filename = `${id}.${ext}`;
    await fs.mkdir(referencesDir, { recursive: true });
    await fs.writeFile(path.join(referencesDir, filename), buffer);

    const rawMode = asString(meta.mode, 'character&style').trim().toLowerCase();
    const mode = VALID_REF_MODES.has(rawMode) ? rawMode : 'character&style';
    const entry = normalizeReferenceAssetMeta({
      id,
      name: asString(meta.name, '').trim() || `参考图 ${referenceAssets.length + 1}`,
      mode,
      preferSameOutfit:
        typeof meta.preferSameOutfit === 'boolean' ? meta.preferSameOutfit : mode !== 'character',
      defaultStrength: meta.defaultStrength ?? 1,
      width: meta.width || 0,
      height: meta.height || 0,
      bytes: buffer.length,
      sha256,
      filename,
      createdAt: nowIso(),
    });

    referenceAssets.unshift(entry);
    await persistReferences();
    return clone(entry);
  }

  async function saveReferenceFromBase64(imageBase64, meta = {}) {
    const clean = stripDataUrlPrefix(imageBase64);
    if (!clean) throw new AppError('请提供参考图 Base64 数据。', 400, 'REFERENCE_EMPTY');
    const buffer = Buffer.from(clean, 'base64');
    return saveReferenceFromBuffer(buffer, meta);
  }

  async function updateReferenceMeta(id, patch = {}) {
    const entry = referenceAssets.find((item) => item.id === id);
    if (!entry) throw new AppError('没有找到这张参考图。', 404, 'REFERENCE_NOT_FOUND');

    if (typeof patch.name === 'string' && patch.name.trim()) {
      entry.name = patch.name.trim().slice(0, 80);
    }
    if (typeof patch.mode === 'string' && VALID_REF_MODES.has(patch.mode.trim().toLowerCase())) {
      entry.mode = patch.mode.trim().toLowerCase();
    }
    if (typeof patch.preferSameOutfit === 'boolean') {
      entry.preferSameOutfit = patch.preferSameOutfit;
    }
    if (patch.defaultStrength !== undefined) {
      entry.defaultStrength = Math.round(clampNumber(patch.defaultStrength, 1, 0, 5) * 100) / 100;
    }
    await persistReferences();
    return clone(entry);
  }

  async function deleteReference(id) {
    const index = referenceAssets.findIndex((item) => item.id === id);
    if (index < 0) throw new AppError('没有找到这张参考图。', 404, 'REFERENCE_NOT_FOUND');
    const [removed] = referenceAssets.splice(index, 1);
    await fs.rm(path.join(referencesDir, removed.filename), { force: true }).catch(() => {});
    // 清理角色库中对该参考图的失效引用
    let charTouched = false;
    for (const char of characters) {
      if (char.referenceAssetId === id) {
        char.referenceAssetId = '';
        charTouched = true;
      }
      for (const outfit of char.outfits) {
        if (outfit.referenceAssetId === id) {
          outfit.referenceAssetId = '';
          charTouched = true;
        }
      }
    }
    await persistReferences();
    if (charTouched) await persistCharacters();
    return clone(removed);
  }

  /** 将参考项中的 assetId 填充为磁盘上的真实 Base64，供协议层组装请求。 */
  async function hydrateReferencesForGeneration(rawRefs) {
    const list = Array.isArray(rawRefs) ? rawRefs : [];
    const hydrated = [];
    for (const item of list) {
      if (!isPlainObject(item) || item.enabled === false) continue;
      if (item.imageBase64 || item.image) {
        hydrated.push({ ...item });
        continue;
      }
      const assetId = asString(item.assetId, '').trim();
      if (!assetId) continue;
      const meta = referenceAssets.find((entry) => entry.id === assetId);
      if (!meta) continue;
      const filePath = path.join(referencesDir, meta.filename);
      if (!(await fileExists(filePath))) continue;
      const buffer = await fs.readFile(filePath);
      hydrated.push({
        ...item,
        name: item.name || meta.name,
        mode: item.mode || meta.mode,
        preferSameOutfit:
          typeof item.preferSameOutfit === 'boolean' ? item.preferSameOutfit : meta.preferSameOutfit,
        strength: item.strength ?? meta.defaultStrength ?? 1,
        imageBase64: buffer.toString('base64'),
      });
    }
    return hydrated;
  }

  return {
    referencesDir,
    init,
    listCharacters,
    findCharacter,
    saveCharacter,
    deleteCharacter,
    exportCharactersJson,
    importCharactersJson,
    buildCharacterSlotFromLibrary,
    listReferences,
    findReference,
    saveReferenceFromBuffer,
    saveReferenceFromBase64,
    updateReferenceMeta,
    deleteReference,
    hydrateReferencesForGeneration,
  };
}

module.exports = {
  MAX_CHARACTER_LIBRARY,
  MAX_OUTFITS_PER_CHARACTER,
  MAX_REFERENCE_ASSETS,
  EXPORT_CHARACTERS_KIND,
  detectImageExtension,
  normalizeLibraryCharacter,
  normalizeReferenceAssetMeta,
  buildCharacterSlotFromLibrary,
  createAssetsStore,
};
