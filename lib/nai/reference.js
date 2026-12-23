'use strict';

const crypto = require('node:crypto');
const { DIRECTOR_SIZES, DIRECTOR_BUCKETS } = require('./capabilities');
const { NaiError } = require('./errors');

/**
 * NovelAI Precise Reference（精确参考 / director_reference_*）与 Image2Image 协议适配层。
 *
 * 严格对齐 NovelAI 官方 Web Client 行为：
 * 1. 参考模式（base_caption）：
 *    - V5 支持 6 种细分描述：
 *      - "character&style"           （角色+画风，优先保持同款衣服 ON）
 *      - "character&style_anyoutfit" （角色+画风，优先保持同款衣服 OFF）
 *      - "character"                 （仅角色，优先保持同款衣服 OFF）
 *      - "character_mainoutfit"      （仅角色，优先保持同款衣服 ON）
 *      - "style"                     （仅画风）
 *      - "costume"                   （仅服装 Outfit Reference，V5 独占）
 *    - V4.5 不支持 "costume"（自动跳过并记录 warning），且自动将两个 *_outfit 变体
 *      折叠回 "character" / "character&style"。
 * 2. V5 Multipart 二进制图像分片转换（applyCacheTransformation）：
 *    - 在 multipart/form-data 请求中，NovelAI 服务端将 JSON 中的图片字段视为 form part 名。
 *    - `parameters.image` -> `"image"` + `parameters.image_cache_secret_key`；
 *    - `parameters.director_reference_images` -> 删除并替换为
 *      `parameters.director_reference_images_cached = [{ cache_secret_key, data: "director_ref_0" }, ...]`；
 *    - 相同 Base64 的图片只作为一个二进制 form part 发送一次。
 */

const MAX_CHARACTER_REFERENCES = 16;
const ANLAS_PER_REFERENCE = 5;
const SESSION_CACHE_SECRET = crypto.randomBytes(32);

const REFERENCE_MODES = Object.freeze([
  'character&style',
  'character',
  'style',
  'outfit',
]);

function clampNumber(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function roundTo(value, decimals = 4) {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/** 剥离 data:image/...;base64, 前缀并清理空白。 */
function stripDataUrlPrefix(raw) {
  if (Buffer.isBuffer(raw)) return raw.toString('base64');
  const text = String(raw || '').trim();
  if (!text) return '';
  const match = text.match(/^data:image\/[a-z0-9.+-]+;base64,([\s\S]+)$/i);
  const body = match ? match[1] : text;
  return body.replace(/\s+/g, '');
}

/** 计算与官方客户端一致的会话内图片缓存键（HMAC-SHA256 hex）。 */
function computeImageCacheKey(base64Text, secret = SESSION_CACHE_SECRET) {
  return crypto.createHmac('sha256', secret).update(String(base64Text), 'utf8').digest('hex');
}

/** 为给定原图宽高挑选最匹配的 V4.5 黑边画布尺寸 [width, height]。 */
function pickV45DirectorCanvas(srcWidth, srcHeight) {
  const w = Math.max(1, Number(srcWidth) || 1024);
  const h = Math.max(1, Number(srcHeight) || 1024);
  const aspect = w / h;
  let best = DIRECTOR_SIZES[0];
  let bestDiff = Infinity;
  for (const candidate of DIRECTOR_SIZES) {
    const diff = Math.abs(candidate[0] / candidate[1] - aspect);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = candidate;
    }
  }
  return best;
}

/** 为给定原图宽高挑选最匹配的 V5 1MP 裁切桶尺寸 [width, height]（按对数宽高比）。 */
function pickV5DirectorBucket(srcWidth, srcHeight) {
  const w = Math.max(1, Number(srcWidth) || 1024);
  const h = Math.max(1, Number(srcHeight) || 1024);
  const logAspect = Math.log(w / h);
  let best = DIRECTOR_BUCKETS[0];
  let bestDiff = Infinity;
  for (const candidate of DIRECTOR_BUCKETS) {
    const diff = Math.abs(logAspect - Math.log(candidate[0] / candidate[1]));
    if (diff < bestDiff) {
      bestDiff = diff;
      best = candidate;
    }
  }
  return best;
}

/**
 * 将用户层 mode + preferSameOutfit 解析为底层 base_caption。
 * 返回 null 表示当前模型不支持该类型（例如在 V4.5 上传了 outfit）。
 */
function resolveReferenceCaption(rawMode, preferSameOutfit, capabilities) {
  const mode = String(rawMode || 'character&style').trim().toLowerCase();
  const supportsOutfits = Boolean(capabilities?.supportsOutfitReference);

  // 直接传入了底层原生描述值时的归一化
  if (mode === 'costume' || mode === 'outfit') {
    return supportsOutfits ? 'costume' : null;
  }
  if (mode === 'style') {
    return 'style';
  }
  if (mode === 'character_mainoutfit') {
    return supportsOutfits ? 'character_mainoutfit' : 'character';
  }
  if (mode === 'character&style_anyoutfit') {
    return supportsOutfits ? 'character&style_anyoutfit' : 'character&style';
  }
  if (mode === 'character') {
    if (supportsOutfits && preferSameOutfit === true) return 'character_mainoutfit';
    return 'character';
  }
  // 默认 character&style：官方默认开启同款服装保持，显式设 false 时切 anyoutfit
  if (supportsOutfits && preferSameOutfit === false) {
    return 'character&style_anyoutfit';
  }
  return 'character&style';
}

/** 归一化单条参考图配置（用于存储与状态传递）。 */
function normalizeReferenceEntry(raw, index = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const imageBase64 = stripDataUrlPrefix(raw.imageBase64 ?? raw.image ?? '');
  const refAssetId = typeof raw.assetId === 'string' ? raw.assetId.trim().slice(0, 80) : '';
  if (!imageBase64 && !refAssetId) return null;

  const rawMode = String(raw.mode || raw.description || 'character&style').trim().toLowerCase();
  let mode = 'character&style';
  let preferSameOutfit =
    typeof raw.preferSameOutfit === 'boolean'
      ? raw.preferSameOutfit
      : rawMode === 'character'
        ? false
        : true;

  if (rawMode === 'outfit' || rawMode === 'costume') {
    mode = 'outfit';
    preferSameOutfit = true;
  } else if (rawMode === 'style') {
    mode = 'style';
    preferSameOutfit = false;
  } else if (rawMode === 'character' || rawMode === 'character_mainoutfit') {
    mode = 'character';
    if (rawMode === 'character_mainoutfit') preferSameOutfit = true;
  } else if (rawMode === 'character&style' || rawMode === 'character&style_anyoutfit') {
    mode = 'character&style';
    if (rawMode === 'character&style_anyoutfit') preferSameOutfit = false;
  }

  return {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 80) : `ref-${index + 1}`,
    assetId: refAssetId,
    name: typeof raw.name === 'string' ? raw.name.trim().slice(0, 80) : '',
    mode,
    preferSameOutfit,
    strength: roundTo(clampNumber(raw.strength, 1, -2, 5), 2),
    fidelity: roundTo(clampNumber(raw.fidelity, 1, 0, 1), 2),
    informationExtracted: roundTo(clampNumber(raw.informationExtracted, 1, 0, 1), 2),
    enabled: raw.enabled !== false,
    imageBase64,
  };
}

/**
 * 编译 Precise Reference 请求参数。
 *
 * @param {Array} references   已填入 imageBase64 的参考图列表
 * @param {object} capabilities 模型能力（resolveCapabilities 返回值）
 * @returns {{ params: object|null, activeCount: number, estimatedExtraAnlas: number, warnings: string[] }}
 */
function buildDirectorReferenceParams(references, capabilities) {
  const warnings = [];
  const enabledList = (Array.isArray(references) ? references : [])
    .map((entry, idx) => normalizeReferenceEntry(entry, idx))
    .filter((entry) => entry && entry.enabled && entry.imageBase64);

  if (enabledList.length === 0) {
    return { params: null, activeCount: 0, estimatedExtraAnlas: 0, warnings };
  }

  if (!capabilities?.supportsPreciseReference) {
    if (capabilities?.id === 'nai-diffusion-5-full-medium') {
      throw new NaiError(
        'V5 Full Medium（蒸馏快速模型）不支持精确参考（Precise Reference）。请切换到 V5 Full / V5 Curated / V4.5，或暂时关闭参考图。',
        { kind: 'input', code: 'NAI_REFERENCE_UNSUPPORTED_MODEL', status: 400 },
      );
    }
    throw new NaiError(
      `当前模型（${capabilities?.label || capabilities?.id || '未知'}）不支持精确参考（Precise Reference），请改用 V5 Full / Curated 或 V4.5。`,
      { kind: 'input', code: 'NAI_REFERENCE_UNSUPPORTED_MODEL', status: 400 },
    );
  }

  const maxRefs = Math.min(
    MAX_CHARACTER_REFERENCES,
    Number(capabilities.maxReferences) || MAX_CHARACTER_REFERENCES,
  );
  const maxStrength = Number(capabilities.maxReferenceStrength) || 1;
  const supportsFidelity = Boolean(capabilities.supportsReferenceFidelity);

  const images = [];
  const descriptions = [];
  const infoExtracted = [];
  const strengths = [];
  const secondaryStrengths = [];

  for (const entry of enabledList) {
    const caption = resolveReferenceCaption(entry.mode, entry.preferSameOutfit, capabilities);
    if (!caption) {
      warnings.push(
        `参考图「${entry.name || entry.id}」为服装参考（Outfit），${capabilities.label} 不支持，已自动跳过。`,
      );
      continue;
    }
    if (images.length >= maxRefs) {
      warnings.push(`精确参考图超过上限 ${maxRefs} 张，多余项已截断。`);
      break;
    }

    images.push(entry.imageBase64);
    descriptions.push({
      caption: {
        base_caption: caption,
        char_captions: [],
      },
      legacy_uc: false,
    });
    infoExtracted.push(clampNumber(entry.informationExtracted, 1, 0, 1));
    strengths.push(roundTo(clampNumber(entry.strength, 1, 0, maxStrength), 2));
    // 官方协议：V4.5 发送 1 - fidelity；V5 无 Fidelity 滑块，固定发送 0。
    secondaryStrengths.push(
      supportsFidelity ? roundTo(1 - clampNumber(entry.fidelity, 1, 0, 1), 4) : 0,
    );
  }

  if (images.length === 0) {
    return { params: null, activeCount: 0, estimatedExtraAnlas: 0, warnings };
  }

  return {
    params: {
      director_reference_images: images,
      director_reference_descriptions: descriptions,
      director_reference_information_extracted: infoExtracted,
      director_reference_strength_values: strengths,
      director_reference_secondary_strength_values: secondaryStrengths,
    },
    activeCount: images.length,
    estimatedExtraAnlas: images.length * ANLAS_PER_REFERENCE,
    warnings,
  };
}

/** 归一化并校验 Img2Img 参数。未启用时返回 null。 */
function buildImg2ImgParams(rawImg2Img, seed) {
  if (!rawImg2Img || typeof rawImg2Img !== 'object' || rawImg2Img.enabled === false) {
    return null;
  }
  const imageBase64 = stripDataUrlPrefix(rawImg2Img.imageBase64 ?? rawImg2Img.image ?? '');
  if (!imageBase64) return null;

  const strength = roundTo(clampNumber(rawImg2Img.strength, 0.62, 0.01, 0.99), 2);
  const noise = roundTo(clampNumber(rawImg2Img.noise, 0, 0, 0.99), 2);
  const extraSeedCandidate = Number.parseInt(rawImg2Img.extraNoiseSeed, 10);
  const extraNoiseSeed =
    Number.isInteger(extraSeedCandidate) && extraSeedCandidate > 0 && extraSeedCandidate <= 0xffffffff - 7
      ? extraSeedCandidate
      : Math.max(1, Math.min(0xffffffff - 7, Number(seed) || 1));

  return {
    image: imageBase64,
    strength,
    noise,
    extra_noise_seed: extraNoiseSeed,
    color_correct: rawImg2Img.colorCorrect !== false,
  };
}

/**
 * V5 Multipart 专用：把 payload.parameters 中的 Base64 图片提取为独立的二进制 form parts，
 * 并就地改写副本为 part 名称与 `*_cached` / `*_cache_secret_key` 结构。
 */
function extractMultipartImageParts(rawPayload, { secret = SESSION_CACHE_SECRET } = {}) {
  const payload = JSON.parse(JSON.stringify(rawPayload));
  const params = payload?.parameters;
  if (!params || typeof params !== 'object') {
    return { payload, files: [] };
  }

  /** @type {Map<string, string>} base64 -> partName */
  const partByBase64 = new Map();
  const assignPart = (b64, preferredName) => {
    const clean = stripDataUrlPrefix(b64);
    if (partByBase64.has(clean)) return partByBase64.get(clean);
    partByBase64.set(clean, preferredName);
    return preferredName;
  };

  for (const key of ['image', 'mask', 'reference_image']) {
    const value = params[key];
    if (typeof value === 'string' && value.trim()) {
      const clean = stripDataUrlPrefix(value);
      params[key] = assignPart(clean, key);
      params[`${key}_cache_secret_key`] = computeImageCacheKey(clean, secret);
    }
  }

  const arrayMappings = [
    ['reference_image_multiple', 'ref_multiple_'],
    ['director_reference_images', 'director_ref_'],
  ];
  for (const [key, prefix] of arrayMappings) {
    const list = params[key];
    if (Array.isArray(list) && list.length > 0) {
      delete params[key];
      params[`${key}_cached`] = list.map((b64, index) => {
        const clean = stripDataUrlPrefix(b64);
        return {
          cache_secret_key: computeImageCacheKey(clean, secret),
          data: assignPart(clean, `${prefix}${index}`),
        };
      });
    }
  }

  const files = [];
  for (const [b64, name] of partByBase64.entries()) {
    files.push({
      name,
      buffer: Buffer.from(b64, 'base64'),
      contentType: 'image/png',
    });
  }

  return { payload, files };
}

/** 估算当前激活的参考图带来的额外 Anlas 消耗（用于前端徽章与诊断）。 */
function estimateReferenceAnlas(references, capabilities) {
  if (!capabilities?.supportsPreciseReference) return 0;
  const supportsOutfits = Boolean(capabilities.supportsOutfitReference);
  const count = (Array.isArray(references) ? references : [])
    .filter((entry) => entry && entry.enabled !== false && (entry.imageBase64 || entry.image || entry.assetId))
    .filter((entry) => supportsOutfits || !['outfit', 'costume'].includes(String(entry.mode || '').toLowerCase()))
    .slice(0, MAX_CHARACTER_REFERENCES).length;
  return count * ANLAS_PER_REFERENCE;
}

module.exports = {
  MAX_CHARACTER_REFERENCES,
  ANLAS_PER_REFERENCE,
  REFERENCE_MODES,
  stripDataUrlPrefix,
  computeImageCacheKey,
  pickV45DirectorCanvas,
  pickV5DirectorBucket,
  resolveReferenceCaption,
  normalizeReferenceEntry,
  buildDirectorReferenceParams,
  buildImg2ImgParams,
  extractMultipartImageParts,
  estimateReferenceAnlas,
};
