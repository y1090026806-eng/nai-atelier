'use strict';

const crypto = require('node:crypto');
const { normalizeUcPreset, normalizeQualityPreset } = require('../nai/capabilities');
const { normalizeUserPresets } = require('../prompts/presets');
const { normalizeSkillIds } = require('../prompts/skills');
const { isPlainObject, asString, clampNumber, clampInt } = require('./fs-utils');

/**
 * 配置模型与无损向后兼容归一化（v3.0）。
 *
 * 100% 兼容旧版 data/config.json 的全部字段（LLM / NovelAI API Key、预设、提示词块、同步口令），
 * 启动时自动迁移补齐新字段，用户无需重新输入任何凭据。
 */

const DEFAULT_SYNC_PORT = 3801;
const MAX_SYNC_TOKEN = 64;
const DEFAULT_NAI_TIMEOUT_SECONDS = 300;
const MAX_PROMPT_BLOCKS = 24;
const MAX_LLM_PRESETS = 30;
const MAX_NAI_PRESETS = 30;
const MAX_MODEL_OPTIONS = 300;

const NAI_SAMPLERS = new Set([
  'k_euler_ancestral',
  'k_euler',
  'k_dpmpp_2m',
  'k_dpmpp_sde',
  'k_dpmpp_2m_sde',
  'k_dpmpp_2s_ancestral',
  'ddim_v3',
]);

const NOISE_SCHEDULES = new Set(['native', 'karras', 'exponential', 'polyexponential']);
const REASONING_EFFORTS = new Set(['low', 'medium', 'high']);
const PROMPT_ROLES = new Set(['system', 'assistant', 'user']);

const LEGACY_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
const GEMINI_OPENAI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai';

const DEFAULT_SYSTEM_PROMPT = `你是 NAI Atelier 的首席视觉导演与专业 NovelAI / Danbooru 提示词架构师。用户会提供一段自然语言画面创意，请提炼并补全契合意境的可视觉化细节，输出精准、自洽的英文视觉提示词。

核心准则：
1. 忠于创作命题：围绕用户描述的主题、情绪与审美意境展开具体视觉元素，不擅自篡改题材，不无端添加未提及的人物或日常戏码；默认保持契合题意的纯净尺度（SFW），仅在用户明确描述时才输出成人向标签。
2. 规范英文表达：普通视觉标签用空格分词（如 silver hair, pleated skirt, backlighting），已知作品名与规范 Danbooru 角色名保留下划线（如 hatsune_miku, blue_archive）。
3. 只写画面可见状态：禁止否定句（写 barefoot 而非 no shoes），禁止时间因果与心理描写（写 wet hair, water droplets 而非 after bath）；注意镜头遮挡自洽（upper body 不写鞋袜，closed eyes 不写瞳色，from behind 不写正脸除非 looking back）。
4. 分工清晰：不要输出通用质量词（masterpiece, best quality, very aesthetic）、画师名或通用画质负面词（lowres, bad anatomy），这些由系统编译器自动装配；若系统在上下文中提供了锁定的出场角色人设或精确参考图避让要求，请严格遵循。
5. 层次与排序：按「人数与主体关系 → 角色外貌与服装材质 → 瞬时动作、表情与视线互动（非对称互动可用 source# / target# / mutual# 区分施受方）→ 具体环境陈设与时间天气 → 摄影机位与景别 → 主光源方向与色调微细节」组织，严格遵循消息末尾要求的输出格式。`;

const DEFAULT_NEGATIVE_PROMPT = [
  'lowres',
  'bad anatomy',
  'bad hands',
  'text',
  'error',
  'missing fingers',
  'extra digit',
  'fewer digits',
  'cropped',
  'worst quality',
  'low quality',
  'jpeg artifacts',
  'signature',
  'watermark',
  'username',
  'blurry',
].join(', ');

const DEFAULT_CONFIG = {
  llm: {
    apiKey: '',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    temperature: 0.4,
    topP: 1,
    maxTokens: 1024,
    reasoningEffort: '',
    timeoutSeconds: 120,
    promptBlocks: [
      {
        id: 'default-system',
        role: 'system',
        position: 'before',
        enabled: true,
        content: DEFAULT_SYSTEM_PROMPT,
      },
    ],
    availableModels: [],
    availableModelsBaseUrl: '',
    presets: [],
    structuredOutput: false,
    activeSkills: [],
    promptPresets: [],
    activePromptPresetId: '',
  },
  novelai: {
    apiKey: '',
    baseUrl: 'https://image.novelai.net',
    model: 'nai-diffusion-4-5-full',
    sampler: 'k_euler_ancestral',
    noiseSchedule: 'karras',
    steps: 28,
    scale: 5,
    cfgRescale: 0,
    width: 832,
    height: 1216,
    seed: -1,
    qualityToggle: true,
    timeoutSeconds: DEFAULT_NAI_TIMEOUT_SECONDS,
    basePositive: '',
    artistPrompt: '',
    negativePrompt: DEFAULT_NEGATIVE_PROMPT,
    ucPresetId: 'heavy',
    qualityPresetId: 'standard',
    transparentBackground: false,
    varietyBoost: false,
    forceSfw: false,
    characters: [],
    activeReferences: [],
    presets: [],
  },
};

function normalizeBaseUrl(value, fallback) {
  const raw = asString(value, '').trim() || fallback;
  return raw.replace(/\/+$/, '');
}

function normalizeDimension(value, fallback) {
  const number = clampNumber(value, fallback, 64, 2048);
  return Math.min(2048, Math.max(64, Math.round(number / 64) * 64));
}

function normalizeSeed(value) {
  const number = typeof value === 'number' ? value : Number.parseInt(value, 10);
  return Number.isInteger(number) && number >= 0 && number <= 0xffffffff ? number : -1;
}

function randomSeed() {
  return crypto.randomBytes(4).readUInt32BE(0);
}

function normalizeCharacters(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const characters = [];
  for (const item of list) {
    if (!isPlainObject(item)) continue;
    const name = asString(item.name, '').trim().slice(0, 60);
    const prompt = asString(item.prompt, '').trim().slice(0, 4_000);
    const characterId = asString(item.characterId, '').trim().slice(0, 80);
    const outfitId = asString(item.outfitId, '').trim().slice(0, 80);
    if (!name && !prompt && !characterId) continue;
    const center = isPlainObject(item.center) ? item.center : {};
    const hasCenter =
      Number.isFinite(Number(center.x ?? item.centerX)) ||
      Number.isFinite(Number(center.y ?? item.centerY));
    const entry = {
      id: asString(item.id, '').trim().slice(0, 80) || crypto.randomUUID(),
      name: name || `角色 ${characters.length + 1}`,
      prompt,
      uc: asString(item.uc ?? item.negative, '').trim().slice(0, 2_000),
      center: hasCenter
        ? {
            x: Math.round(clampNumber(center.x ?? item.centerX, 0.5, 0, 1) * 1000) / 1000,
            y: Math.round(clampNumber(center.y ?? item.centerY, 0.5, 0, 1) * 1000) / 1000,
          }
        : null,
      enabled: item.enabled !== false,
    };
    if (characterId) entry.characterId = characterId;
    if (outfitId) entry.outfitId = outfitId;
    characters.push(entry);
    if (characters.length >= 10) break;
  }
  return characters;
}

/** 配置中只存参考图资产 ID 与参数引用，不存大体积 Base64。 */
function normalizeActiveReferences(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const refs = [];
  const modes = new Set(['character&style', 'character', 'style', 'outfit']);
  for (const item of list) {
    if (!isPlainObject(item)) continue;
    const assetId = asString(item.assetId, '').trim().slice(0, 80);
    if (!assetId) continue;
    const rawMode = asString(item.mode, 'character&style').trim().toLowerCase();
    const mode = modes.has(rawMode) ? rawMode : 'character&style';
    refs.push({
      id: asString(item.id, '').trim().slice(0, 80) || crypto.randomUUID(),
      assetId,
      name: asString(item.name, '').trim().slice(0, 80),
      mode,
      preferSameOutfit:
        typeof item.preferSameOutfit === 'boolean' ? item.preferSameOutfit : mode !== 'character',
      strength: Math.round(clampNumber(item.strength, 1, 0, 5) * 100) / 100,
      fidelity: Math.round(clampNumber(item.fidelity, 1, 0, 1) * 100) / 100,
      informationExtracted: Math.round(clampNumber(item.informationExtracted, 1, 0, 1) * 100) / 100,
      enabled: item.enabled !== false,
    });
    if (refs.length >= 16) break;
  }
  return refs;
}

function normalizePromptBlocks(rawBlocks, fallbackText) {
  if (!Array.isArray(rawBlocks)) {
    const content = asString(fallbackText, '').trim()
      ? asString(fallbackText, '')
      : DEFAULT_SYSTEM_PROMPT;
    return [
      {
        id: crypto.randomUUID(),
        role: 'system',
        position: 'before',
        enabled: true,
        content,
      },
    ];
  }

  const blocks = [];
  for (const raw of rawBlocks.slice(0, MAX_PROMPT_BLOCKS)) {
    if (!isPlainObject(raw)) continue;
    blocks.push({
      id: asString(raw.id, '').trim().slice(0, 80) || crypto.randomUUID(),
      role: PROMPT_ROLES.has(raw.role) ? raw.role : 'system',
      position: raw.position === 'after' ? 'after' : 'before',
      enabled: raw.enabled !== false,
      content: asString(raw.content, '').slice(0, 16_000),
    });
  }
  return blocks;
}

function normalizeModelOptions(value) {
  const rows = Array.isArray(value) ? value : [];
  const models = [];
  for (const row of rows) {
    if (typeof row !== 'string') continue;
    const id = row.trim().slice(0, 200);
    if (!id || models.includes(id)) continue;
    models.push(id);
    if (models.length >= MAX_MODEL_OPTIONS) break;
  }
  return models;
}

function normalizeLlmCore(source, legacyGemini = false) {
  const defaults = DEFAULT_CONFIG.llm;
  const fallbackBaseUrl = legacyGemini ? GEMINI_OPENAI_BASE_URL : defaults.baseUrl;
  let baseUrl = normalizeBaseUrl(source.baseUrl, fallbackBaseUrl);
  if (legacyGemini && baseUrl.toLowerCase() === LEGACY_GEMINI_BASE_URL) {
    baseUrl = GEMINI_OPENAI_BASE_URL;
  }

  const fallbackModel = legacyGemini ? 'gemini-2.5-flash' : defaults.model;
  const model = asString(source.model, fallbackModel).trim().slice(0, 200) || fallbackModel;

  return {
    apiKey: asString(source.apiKey, '').trim().slice(0, 1_000),
    baseUrl: normalizeBaseUrl(baseUrl, fallbackBaseUrl),
    model,
    temperature: clampNumber(source.temperature, defaults.temperature, 0, 2),
    topP: Math.round(clampNumber(source.topP, defaults.topP, 0, 1) * 100) / 100,
    maxTokens: clampInt(source.maxTokens, defaults.maxTokens, 16, 32_768),
    reasoningEffort: REASONING_EFFORTS.has(source.reasoningEffort) ? source.reasoningEffort : '',
    timeoutSeconds: clampInt(source.timeoutSeconds, defaults.timeoutSeconds, 10, 600),
    promptBlocks: normalizePromptBlocks(source.promptBlocks, source.systemPrompt),
    structuredOutput: source.structuredOutput === true,
    activeSkills: normalizeSkillIds(source.activeSkills),
    promptPresets: normalizeUserPresets(source.promptPresets),
    activePromptPresetId: asString(source.activePromptPresetId, '').trim().slice(0, 80),
  };
}

function normalizeLlmPreset(raw) {
  if (!isPlainObject(raw)) return null;
  const name = asString(raw.name, '').trim().slice(0, 60);
  if (!name) return null;

  const { promptPresets, activePromptPresetId, activeSkills, ...core } = normalizeLlmCore(raw);
  return {
    id: asString(raw.id, '').trim().slice(0, 80) || crypto.randomUUID(),
    name,
    ...core,
    availableModels: normalizeModelOptions(raw.availableModels),
    availableModelsBaseUrl: normalizeBaseUrl(raw.availableModelsBaseUrl, ''),
  };
}

function normalizeNovelAiCore(source) {
  const defaults = DEFAULT_CONFIG.novelai;
  const modelCandidate = asString(source.model, defaults.model).trim().slice(0, 120);
  const model = /^[a-z0-9][a-z0-9._-]*$/i.test(modelCandidate) ? modelCandidate : defaults.model;

  return {
    apiKey: asString(source.apiKey, '').trim().slice(0, 1_000),
    baseUrl: normalizeBaseUrl(source.baseUrl, defaults.baseUrl),
    model,
    sampler: NAI_SAMPLERS.has(source.sampler) ? source.sampler : defaults.sampler,
    noiseSchedule: NOISE_SCHEDULES.has(source.noiseSchedule)
      ? source.noiseSchedule
      : defaults.noiseSchedule,
    steps: clampInt(source.steps, defaults.steps, 1, 50),
    scale: Math.round(clampNumber(source.scale, defaults.scale, 1, 10) * 100) / 100,
    cfgRescale: Math.round(clampNumber(source.cfgRescale, defaults.cfgRescale, 0, 1) * 100) / 100,
    width: normalizeDimension(source.width, defaults.width),
    height: normalizeDimension(source.height, defaults.height),
    seed: normalizeSeed(source.seed),
    qualityToggle:
      typeof source.qualityToggle === 'boolean' ? source.qualityToggle : defaults.qualityToggle,
    timeoutSeconds: clampInt(source.timeoutSeconds, DEFAULT_NAI_TIMEOUT_SECONDS, 30, 900),
    basePositive: asString(source.basePositive, defaults.basePositive).slice(0, 8_000),
    artistPrompt: asString(source.artistPrompt, defaults.artistPrompt).slice(0, 4_000),
    negativePrompt: asString(source.negativePrompt, defaults.negativePrompt).slice(0, 8_000),
    ucPresetId: normalizeUcPreset(source.ucPresetId),
    qualityPresetId: normalizeQualityPreset(source.qualityPresetId),
    transparentBackground: source.transparentBackground === true,
    varietyBoost: source.varietyBoost === true,
    forceSfw: source.forceSfw === true,
    characters: normalizeCharacters(source.characters),
    activeReferences: normalizeActiveReferences(source.activeReferences),
  };
}

function normalizeNovelAiPreset(raw) {
  if (!isPlainObject(raw)) return null;
  const name = asString(raw.name, '').trim().slice(0, 60);
  if (!name) return null;

  const core = normalizeNovelAiCore(raw);
  const { apiKey, baseUrl, timeoutSeconds, ...settings } = core;
  return {
    id: asString(raw.id, '').trim().slice(0, 80) || crypto.randomUUID(),
    name,
    ...settings,
  };
}

function generateSyncToken() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(12);
  let body = '';
  for (let index = 0; index < 12; index += 1) body += alphabet[bytes[index] % alphabet.length];
  return `nai-${body.slice(0, 4)}-${body.slice(4, 8)}-${body.slice(8, 12)}`;
}

function normalizeSyncSettings(raw) {
  const source = isPlainObject(raw) ? raw : {};
  const token = asString(source.token, '').trim();
  const deviceName = asString(source.deviceName, '').trim().slice(0, 40);
  const lastSyncAt = new Date(asString(source.lastSyncAt, ''));
  return {
    enabled: Boolean(source.enabled),
    port: clampInt(source.port, DEFAULT_SYNC_PORT, 1024, 65535),
    token: /^[!-~]{6,64}$/.test(token) ? token.slice(0, MAX_SYNC_TOKEN) : generateSyncToken(),
    deviceName: deviceName || asString(process.env.COMPUTERNAME, '').slice(0, 40) || 'NAI-Atelier',
    lastPeerUrl: asString(source.lastPeerUrl, '').trim().slice(0, 200),
    lastSyncAt: Number.isNaN(lastSyncAt.getTime()) ? '' : lastSyncAt.toISOString(),
  };
}

function normalizeConfig(raw) {
  const source = isPlainObject(raw) ? raw : {};
  const llmSource = isPlainObject(source.llm) ? source.llm : {};
  const naiSource = isPlainObject(source.novelai) ? source.novelai : {};

  const legacyGemini = llmSource.provider === 'gemini';
  const llmCore = normalizeLlmCore(llmSource, legacyGemini);
  const presets = Array.isArray(llmSource.presets)
    ? llmSource.presets.map(normalizeLlmPreset).filter(Boolean).slice(0, MAX_LLM_PRESETS)
    : [];

  const naiCore = normalizeNovelAiCore(naiSource);
  const naiPresets = Array.isArray(naiSource.presets)
    ? naiSource.presets.map(normalizeNovelAiPreset).filter(Boolean).slice(0, MAX_NAI_PRESETS)
    : [];

  return {
    llm: {
      ...llmCore,
      availableModels: normalizeModelOptions(llmSource.availableModels),
      availableModelsBaseUrl: normalizeBaseUrl(llmSource.availableModelsBaseUrl, ''),
      presets,
    },
    novelai: {
      ...naiCore,
      presets: naiPresets,
    },
    sync: normalizeSyncSettings(source.sync),
  };
}

module.exports = {
  DEFAULT_SYNC_PORT,
  MAX_SYNC_TOKEN,
  DEFAULT_NAI_TIMEOUT_SECONDS,
  MAX_PROMPT_BLOCKS,
  MAX_LLM_PRESETS,
  MAX_NAI_PRESETS,
  MAX_MODEL_OPTIONS,
  NAI_SAMPLERS,
  NOISE_SCHEDULES,
  REASONING_EFFORTS,
  PROMPT_ROLES,
  DEFAULT_SYSTEM_PROMPT,
  DEFAULT_NEGATIVE_PROMPT,
  DEFAULT_CONFIG,
  normalizeBaseUrl,
  normalizeDimension,
  normalizeSeed,
  randomSeed,
  normalizeCharacters,
  normalizeActiveReferences,
  normalizePromptBlocks,
  normalizeModelOptions,
  normalizeSyncSettings,
  normalizeConfig,
};
