'use strict';

/**
 * NovelAI 模型能力表（v3.0）。
 *
 * 集中定义所有模型家族的协议差异：
 * 1. 端点与传输格式（V5: msgpack-stream + multipart；旧模型: JSON + ZIP）；
 * 2. 多角色通道、坐标模式与锁定参数（如 V5 Full Medium 蒸馏锁定）；
 * 3. Precise Reference（精确参考：V5 97-bucket / 服装参考；V4.5 黑边画布 + Fidelity）；
 * 4. Image2Image（图生图）与附加 Anlas 成本估算。
 */

const LEGACY_IMAGE_TRANSPORT = 'image';
const V5_STREAM_TRANSPORT = 'msgpack-stream';

/** V4.5 Precise Reference 官方要求的三种标准黑边画布尺寸。 */
const DIRECTOR_SIZES = Object.freeze([
  [1024, 1536],
  [1536, 1024],
  [1472, 1472],
]);

/** V5 Precise Reference 官方客户端使用的 97 个 ~1MP 64 对齐裁切桶。 */
function computeV5DirectorBuckets() {
  const portrait = [];
  for (let height = 4096; height >= 1024; height -= 64) {
    const width = Math.floor(1048576 / (height * 64)) * 64;
    portrait.push([width, height]);
  }
  const landscape = [];
  for (let index = portrait.length - 2; index >= 0; index -= 1) {
    const [w, h] = portrait[index];
    landscape.push([h, w]);
  }
  return Object.freeze([...portrait, ...landscape]);
}

const DIRECTOR_BUCKETS = computeV5DirectorBuckets();

const V5_COMMON = {
  family: 'v5',
  transport: V5_STREAM_TRANSPORT,
  endpoint: '/ai/generate-image-stream',
  paramsVersion: 4,
  maxCharacters: 10,
  centerMode: 'normalized',
  supportsCharacterPrompts: true,
  supportsV5Presets: true,
  supportsTransparentBackground: true,
  supportsVibe: false,
  supportsVarietyBoost: false,
  supportsImg2Img: true,
  supportsPreciseReference: true,
  preciseReferenceMode: 'v5-bucket',
  supportsOutfitReference: true,
  supportsReferenceFidelity: false,
  maxReferences: 16,
  maxReferenceStrength: 5,
  defaults: { steps: 23, scale: 7, sampler: 'k_euler_ancestral', noiseSchedule: 'karras' },
};

const V4_COMMON = {
  transport: LEGACY_IMAGE_TRANSPORT,
  endpoint: '/ai/generate-image',
  paramsVersion: 3,
  maxCharacters: 6,
  centerMode: 'grid',
  supportsCharacterPrompts: true,
  supportsV5Presets: false,
  supportsTransparentBackground: false,
  supportsVibe: true,
  supportsImg2Img: true,
  supportsPreciseReference: false,
  preciseReferenceMode: null,
  supportsOutfitReference: false,
  supportsReferenceFidelity: false,
  maxReferences: 0,
  maxReferenceStrength: 1,
  defaults: { steps: 28, scale: 5, sampler: 'k_euler_ancestral', noiseSchedule: 'karras' },
};

const MODEL_CAPABILITIES = {
  'nai-diffusion-5-full': {
    ...V5_COMMON,
    id: 'nai-diffusion-5-full',
    label: 'V5 Full',
    supportsVarietyBoost: false,
  },
  'nai-diffusion-5-full-medium': {
    ...V5_COMMON,
    id: 'nai-diffusion-5-full-medium',
    label: 'V5 Full Medium（蒸馏）',
    // 蒸馏快速模型：锁定 14 步 + Euler Ancestral + Karras，不支持 Precise Reference。
    lockedSteps: 14,
    lockedSampler: 'k_euler_ancestral',
    lockedNoiseSchedule: 'karras',
    supportsPreciseReference: false,
    preciseReferenceMode: null,
    supportsOutfitReference: false,
    maxReferences: 0,
  },
  'nai-diffusion-5-curated': {
    ...V5_COMMON,
    id: 'nai-diffusion-5-curated',
    label: 'V5 Curated',
  },
  'nai-diffusion-4-5-full': {
    ...V4_COMMON,
    id: 'nai-diffusion-4-5-full',
    label: 'V4.5 Full',
    family: 'v4.5',
    supportsVarietyBoost: true,
    supportsPreciseReference: true,
    preciseReferenceMode: 'v45-padded',
    supportsReferenceFidelity: true,
    maxReferences: 16,
    maxReferenceStrength: 1,
  },
  'nai-diffusion-4-5-curated': {
    ...V4_COMMON,
    id: 'nai-diffusion-4-5-curated',
    label: 'V4.5 Curated',
    family: 'v4.5',
    supportsVarietyBoost: true,
    supportsPreciseReference: true,
    preciseReferenceMode: 'v45-padded',
    supportsReferenceFidelity: true,
    maxReferences: 16,
    maxReferenceStrength: 1,
  },
  'nai-diffusion-4-full': {
    ...V4_COMMON,
    id: 'nai-diffusion-4-full',
    label: 'V4 Full',
    family: 'v4',
  },
  'nai-diffusion-4-curated-preview': {
    ...V4_COMMON,
    id: 'nai-diffusion-4-curated-preview',
    label: 'V4 Curated',
    family: 'v4',
  },
  'nai-diffusion-3': {
    ...V4_COMMON,
    id: 'nai-diffusion-3',
    label: 'V3',
    family: 'v3',
    paramsVersion: 3,
    maxCharacters: 0,
    supportsCharacterPrompts: false,
    supportsVibe: false,
    supportsV5Presets: false,
    defaults: { steps: 28, scale: 5, sampler: 'k_euler_ancestral', noiseSchedule: 'karras' },
  },
  'nai-diffusion-3-full': {
    ...V4_COMMON,
    id: 'nai-diffusion-3-full',
    label: 'V3 Full',
    family: 'v3',
    paramsVersion: 3,
    maxCharacters: 0,
    supportsCharacterPrompts: false,
    supportsVibe: false,
    supportsV5Presets: false,
    defaults: { steps: 28, scale: 5, sampler: 'k_euler_ancestral', noiseSchedule: 'karras' },
  },
  'nai-diffusion-3-curated': {
    ...V4_COMMON,
    id: 'nai-diffusion-3-curated',
    label: 'V3 Curated',
    family: 'v3',
    maxCharacters: 0,
    supportsCharacterPrompts: false,
    supportsVibe: false,
    supportsV5Presets: false,
  },
  'nai-diffusion-furry-3': {
    ...V4_COMMON,
    id: 'nai-diffusion-furry-3',
    label: 'Furry V3',
    family: 'v3',
    maxCharacters: 0,
    supportsCharacterPrompts: false,
    supportsVibe: false,
    supportsV5Presets: false,
  },
};

function inferCapabilities(modelId) {
  const id = String(modelId || '').trim();
  if (/^nai-diffusion-5-full-medium/i.test(id)) {
    return { ...MODEL_CAPABILITIES['nai-diffusion-5-full-medium'], id, label: id || 'V5 Medium' };
  }
  if (/^nai-diffusion-5/i.test(id)) {
    return { ...MODEL_CAPABILITIES['nai-diffusion-5-full'], id, label: id || 'V5' };
  }
  if (/^nai-diffusion-4-5/i.test(id)) {
    return { ...MODEL_CAPABILITIES['nai-diffusion-4-5-full'], id, label: id || 'V4.5' };
  }
  if (/^nai-diffusion-4/i.test(id)) {
    return { ...MODEL_CAPABILITIES['nai-diffusion-4-full'], id, label: id || 'V4' };
  }
  return { ...MODEL_CAPABILITIES['nai-diffusion-3-full'], id, label: id || 'V3' };
}

function resolveCapabilities(modelId) {
  const id = String(modelId || '').trim();
  return MODEL_CAPABILITIES[id] || inferCapabilities(id);
}

function listModelCapabilities() {
  return Object.values(MODEL_CAPABILITIES).map((entry) => ({
    id: entry.id,
    label: entry.label,
    family: entry.family,
    transport: entry.transport,
    maxCharacters: entry.maxCharacters,
    centerMode: entry.centerMode,
    supportsCharacterPrompts: entry.supportsCharacterPrompts,
    supportsV5Presets: entry.supportsV5Presets,
    supportsTransparentBackground: entry.supportsTransparentBackground,
    supportsVibe: entry.supportsVibe,
    supportsVarietyBoost: entry.supportsVarietyBoost,
    supportsImg2Img: entry.supportsImg2Img,
    supportsPreciseReference: entry.supportsPreciseReference,
    preciseReferenceMode: entry.preciseReferenceMode,
    supportsOutfitReference: entry.supportsOutfitReference,
    supportsReferenceFidelity: entry.supportsReferenceFidelity,
    maxReferences: entry.maxReferences,
    maxReferenceStrength: entry.maxReferenceStrength,
    lockedSteps: entry.lockedSteps || null,
    lockedSampler: entry.lockedSampler || null,
    lockedNoiseSchedule: entry.lockedNoiseSchedule || null,
    defaults: entry.defaults || null,
  }));
}

function varietyBoostSigma(width, height) {
  const w = Number(width) || 832;
  const h = Number(height) || 1216;
  return Math.round(Math.sqrt((w * h) / 1011712) * 58 * 100) / 100;
}

const UC_PRESETS = {
  heavy: { id: 'heavy', label: '重度（默认）', legacyValue: 0 },
  light: { id: 'light', label: '轻度', legacyValue: 1 },
  humanFocus: { id: 'humanFocus', label: '人物特化', legacyValue: 2 },
  furryFocus: { id: 'furryFocus', label: '兽人特化', legacyValue: 3 },
  none: { id: 'none', label: '不使用', legacyValue: -1 },
};

const QUALITY_PRESETS = {
  standard: { id: 'standard', label: '标准', tags: 'very aesthetic, masterpiece, no text' },
  light: { id: 'light', label: '轻度', tags: 'very aesthetic, amazing quality, no text' },
  none: { id: 'none', label: '不使用', tags: '' },
};

function normalizeUcPreset(value) {
  const id = String(value ?? '').trim();
  return UC_PRESETS[id] ? id : 'heavy';
}

function normalizeQualityPreset(value) {
  const id = String(value ?? '').trim();
  return QUALITY_PRESETS[id] ? id : 'standard';
}

module.exports = {
  MODEL_CAPABILITIES,
  UC_PRESETS,
  QUALITY_PRESETS,
  DIRECTOR_SIZES,
  DIRECTOR_BUCKETS,
  computeV5DirectorBuckets,
  resolveCapabilities,
  inferCapabilities,
  listModelCapabilities,
  varietyBoostSigma,
  normalizeUcPreset,
  normalizeQualityPreset,
  V5_STREAM_TRANSPORT,
  LEGACY_IMAGE_TRANSPORT,
};
