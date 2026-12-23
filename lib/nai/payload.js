'use strict';

const { varietyBoostSigma } = require('./capabilities');
const {
  buildDirectorReferenceParams,
  buildImg2ImgParams,
  extractMultipartImageParts,
} = require('./reference');

/**
 * NovelAI 请求体构造（v3.0）。
 *
 * 支持两条协议线与三种条件输入：
 * - 协议线：V5（`params_version: 4` + multipart + msgpack 流）与旧模型（`params_version: 3` + JSON + ZIP）；
 * - 条件输入：角色提示词与坐标（`characterPrompts` + `v4_prompt`）、
 *   Precise Reference（`director_reference_*`）、Image2Image（`action: "img2img"`）。
 *
 * V5 携带二进制图片（Img2Img 底图或 Precise Reference 参考图）时，由
 * `buildGenerationPayload()` 自动提取为独立的二进制 multipart 分片并写入 `*_cached` 引用。
 */

const DEFAULT_UC_PRESET_ID = 'heavy';
const DEFAULT_QUALITY_PRESET_ID = 'standard';

function clampInt(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

function baseParameters({ novai, capabilities, seed, negative, paramsVersion }) {
  const sampler = capabilities.lockedSampler || novai.sampler;
  const steps = capabilities.lockedSteps || clampInt(novai.steps, 28, 1, 50);
  const noiseSchedule = capabilities.lockedNoiseSchedule || novai.noiseSchedule;

  return {
    width: novai.width,
    height: novai.height,
    n_samples: 1,
    seed,
    sampler,
    steps,
    scale: novai.scale,
    cfg_rescale: novai.cfgRescale,
    noise_schedule: noiseSchedule,
    params_version: paramsVersion,
    negative_prompt: negative,
    dynamic_thresholding: false,
    controlnet_strength: 1,
    add_original_image: true,
    prefer_brownian: true,
  };
}

function applyConditioningParameters(parameters, { capabilities, seed, references, img2img }) {
  const warnings = [];
  let action = 'generate';
  let activeReferenceCount = 0;
  let estimatedExtraAnlas = 0;

  const i2i = buildImg2ImgParams(img2img, seed);
  if (i2i) {
    action = 'img2img';
    parameters.image = i2i.image;
    parameters.strength = i2i.strength;
    parameters.noise = i2i.noise;
    parameters.extra_noise_seed = i2i.extra_noise_seed;
    parameters.color_correct = i2i.color_correct;
  }

  if (Array.isArray(references) && references.length > 0) {
    const refResult = buildDirectorReferenceParams(references, capabilities);
    warnings.push(...refResult.warnings);
    if (refResult.params) {
      Object.assign(parameters, refResult.params);
      activeReferenceCount = refResult.activeCount;
      estimatedExtraAnlas = refResult.estimatedExtraAnlas;
    }
  }

  return { action, activeReferenceCount, estimatedExtraAnlas, warnings };
}

function buildV5Payload({ novai, compiled, capabilities, seed, references = null, img2img = null }) {
  const positive = compiled.positive;
  const negative = compiled.negative;
  const characters = compiled.characters || [];
  const useCoords = characters.length > 0;
  const transparent = Boolean(novai.transparentBackground);

  const parameters = {
    ...baseParameters({
      novai,
      capabilities,
      seed,
      negative,
      paramsVersion: capabilities.paramsVersion || 4,
    }),
    ucPreset: 0,
    qualityToggle: true,
    ucPresetId: novai.ucPresetId || DEFAULT_UC_PRESET_ID,
    qualityPresetId: novai.qualityPresetId || DEFAULT_QUALITY_PRESET_ID,
    uc: negative,
    use_coords: useCoords,
    use_order: true,
    legacy_uc: false,
    stream: 'msgpack',
    image_format: 'png',
    normalize_reference_strength_multiple: true,
    straight_alpha: transparent,
    ...(transparent ? { tag_hint_transparent_background: true } : {}),
    characterPrompts: characters.map((item) => ({
      prompt: item.prompt,
      uc: item.uc || '',
      center: { x: item.center.x, y: item.center.y },
      enabled: true,
    })),
    v4_prompt: {
      caption: {
        base_caption: positive,
        char_captions: characters.map((item) => ({
          char_caption: item.prompt,
          centers: [{ x: item.center.x, y: item.center.y }],
        })),
      },
      use_coords: useCoords,
      use_order: true,
      legacy_uc: false,
    },
    v4_negative_prompt: {
      caption: {
        base_caption: negative,
        char_captions: characters.map((item) => ({
          char_caption: item.uc || '',
          centers: [{ x: item.center.x, y: item.center.y }],
        })),
      },
      use_coords: useCoords,
      use_order: false,
      legacy_uc: false,
    },
  };

  const cond = applyConditioningParameters(parameters, {
    capabilities,
    seed,
    references: references || novai.references,
    img2img: img2img || novai.img2img,
  });

  const payload = {
    input: positive,
    model: novai.model,
    action: cond.action,
    parameters,
    use_new_shared_trial: true,
  };

  if (cond.warnings.length && Array.isArray(compiled?.warnings)) {
    compiled.warnings.push(...cond.warnings);
  }

  return payload;
}

function buildLegacyPayload({ novai, compiled, capabilities, seed, references = null, img2img = null }) {
  const positive = compiled.positive;
  const negative = compiled.negative;
  const characters = (compiled.characters || []).filter((item) => item.prompt);
  const supportsCharacters = capabilities.supportsCharacterPrompts && characters.length > 0;
  const useCoords = supportsCharacters
    ? characters.some(
        (item) => Math.abs(item.center.x - 0.5) > 0.001 || Math.abs(item.center.y - 0.5) > 0.001,
      )
    : false;

  const parameters = {
    ...baseParameters({
      novai,
      capabilities,
      seed,
      negative,
      paramsVersion: capabilities.paramsVersion || 3,
    }),
    ucPreset: 0,
    qualityToggle: Boolean(novai.qualityToggle),
    legacy: false,
    legacy_v3_extend: false,
  };

  if (capabilities.supportsCharacterPrompts) {
    parameters.characterPrompts = characters.map((item) => ({
      prompt: item.prompt,
      uc: item.uc || '',
      center: { x: item.center.x, y: item.center.y },
      enabled: true,
    }));
    parameters.use_coords = useCoords;
    parameters.legacy_uc = false;
    parameters.v4_prompt = {
      caption: {
        base_caption: positive,
        char_captions: characters.map((item) => ({
          char_caption: item.prompt,
          centers: [{ x: item.center.x, y: item.center.y }],
        })),
      },
      use_coords: useCoords,
      use_order: true,
      legacy_uc: false,
    };
    parameters.v4_negative_prompt = {
      caption: {
        base_caption: negative,
        char_captions: characters.map((item) => ({
          char_caption: item.uc || '',
          centers: [{ x: item.center.x, y: item.center.y }],
        })),
      },
      use_coords: useCoords,
      use_order: false,
      legacy_uc: false,
    };
  }

  if (capabilities.supportsVarietyBoost && novai.varietyBoost) {
    parameters.skip_cfg_above_sigma = varietyBoostSigma(novai.width, novai.height);
  }

  const cond = applyConditioningParameters(parameters, {
    capabilities,
    seed,
    references: references || novai.references,
    img2img: img2img || novai.img2img,
  });

  if (cond.action === 'img2img') {
    parameters.sm = false;
    parameters.sm_dyn = false;
  }

  if (cond.warnings.length && Array.isArray(compiled?.warnings)) {
    compiled.warnings.push(...cond.warnings);
  }

  return {
    input: positive,
    model: novai.model,
    action: cond.action,
    parameters,
  };
}

/** 统一出口：根据能力表选择协议，V5 自动拆分二进制图片分片。 */
function buildGenerationPayload({
  novai,
  compiled,
  capabilities,
  seed,
  references = null,
  img2img = null,
}) {
  const isV5 = capabilities.transport === 'msgpack-stream';
  const rawPayload = isV5
    ? buildV5Payload({ novai, compiled, capabilities, seed, references, img2img })
    : buildLegacyPayload({ novai, compiled, capabilities, seed, references, img2img });

  let payload = rawPayload;
  let files = [];
  if (isV5) {
    const split = extractMultipartImageParts(rawPayload);
    payload = split.payload;
    files = split.files;
  }

  return {
    payload,
    files,
    endpointPath: capabilities.endpoint || (isV5 ? '/ai/generate-image-stream' : '/ai/generate-image'),
    transport: capabilities.transport,
    contentType: isV5 ? 'multipart/form-data' : 'application/json',
  };
}

module.exports = {
  buildV5Payload,
  buildLegacyPayload,
  buildGenerationPayload,
  DEFAULT_UC_PRESET_ID,
  DEFAULT_QUALITY_PRESET_ID,
};
