'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const axios = require('axios');
const AdmZip = require('adm-zip');

const { resolveCapabilities } = require('./nai/capabilities');
const { compilePrompt } = require('./nai/compile');
const { buildGenerationPayload } = require('./nai/payload');
const { requestImage } = require('./nai/transport');
const { NaiError } = require('./nai/errors');
const { promptTags, tagDedupeKey, dedupeTags } = require('./prompts/tags');
const { parseStructuredOutput, parseComicPlanOutput } = require('./prompts/parse');
const { buildComicPlannerMessages } = require('./prompts/comic-planner');
const {
  normalizeSkillIds,
  buildCreativeSkillsBlock,
  buildRuntimeContextBlock,
  hasEmbeddedOutputContract,
} = require('./prompts/skills');
const { detectImageExtension } = require('./store/assets-store');
const { cleanRecordTitle, fallbackRecordTitle, MAX_RERENDER_PROMPT } = require('./store/gallery-store');
const {
  NAI_SAMPLERS,
  NOISE_SCHEDULES,
  randomSeed,
  normalizeCharacters,
  normalizeConfig,
} = require('./store/config-store');
const {
  AppError,
  clone,
  isPlainObject,
  asString,
  assertHttpUrl,
} = require('./store/fs-utils');

/**
 * LLM 标签/分镜编剧与 NovelAI 图像渲染核心编排引擎（v3.0）。
 */

const MODEL_LIST_TIMEOUT_MS = 30_000;

const TITLE_FORMAT_HINT = [
  '在保持原有标签输出格式的前提下，另外给出一个简短中文标题。',
  '如果输出纯文本标签，请在最后另起一行写 `TITLE: <标题>`；',
  '如果输出 JSON，请增加 `"title": "<标题>"` 字段。',
  '标题不超过 24 个汉字，不要解释。',
].join('\n');

const STRUCTURED_FORMAT_HINT = [
  '只输出一个 JSON 对象，不要解释，也不要代码围栏。',
  '结构：{"title":"简短中文标题","scene":"英文 Danbooru 标签，逗号分隔",',
  '"characters":[{"name":"角色名","prompt":"英文标签","uc":"可选的负面标签","center":{"x":0.33,"y":0.5}}],',
  '"negative":"可选的负面标签"}',
  'scene 与 characters 至少有一项非空；center 用 0–1 的归一化坐标，拿不准就省略这个字段。',
].join('\n');

function safeJsonParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function extractApiErrorDetail(data) {
  let source = data;
  if (Buffer.isBuffer(source) || source instanceof ArrayBuffer) {
    const text = Buffer.from(source).toString('utf8').slice(0, 8_000);
    source = safeJsonParse(text) ?? text;
  }
  if (typeof source === 'string') {
    return source.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 400);
  }
  if (!isPlainObject(source)) return '';

  const candidates = [
    source.error?.message,
    source.error?.status,
    source.message,
    source.detail,
    source.msg,
  ];
  if (Array.isArray(source.errors) && source.errors.length > 0) {
    candidates.push(source.errors[0]?.message ?? source.errors[0]);
  }
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.replace(/\s+/g, ' ').trim().slice(0, 400);
    }
  }
  return '';
}

function isCancelError(error) {
  return (
    error?.code === 'ERR_CANCELED' ||
    error?.code === 'NAI_ABORTED' ||
    error?.code === 'CANCELED' ||
    error?.name === 'CanceledError' ||
    error?.name === 'AbortError' ||
    error === 'CANCELED'
  );
}

function canceledError() {
  return new AppError('生成已取消。', 499, 'CANCELED');
}

function cleanAxiosNetworkMessage(label, error, timeoutSeconds) {
  const code = error?.code || '';
  if (code === 'ECONNABORTED' || code === 'ETIMEDOUT') {
    return new AppError(
      `${label} 请求超时${timeoutSeconds ? `（超过 ${timeoutSeconds} 秒）` : ''}，请检查网络或稍后重试。`,
      504,
      'UPSTREAM_TIMEOUT',
    );
  }
  if (code === 'ENOTFOUND') {
    return new AppError(`${label} 接口域名无法解析，请检查 Base URL 或网络代理。`, 502, 'UPSTREAM_DNS');
  }
  if (code === 'ECONNREFUSED') {
    return new AppError(`${label} 接口拒绝连接，请确认地址与本地网络。`, 502, 'UPSTREAM_REFUSED');
  }
  return new AppError(
    `${label} 网络请求失败：${error?.message || '未知网络错误'}`,
    502,
    'UPSTREAM_NETWORK',
  );
}

function publicErrorInfo(error) {
  if (error instanceof AppError) {
    return { status: error.status, code: error.code, message: error.message };
  }
  if (error instanceof NaiError) {
    const status =
      error.kind === 'config' || error.kind === 'input'
        ? 400
        : error.kind === 'aborted'
          ? 499
          : error.status === 504
            ? 504
            : 502;
    return { status, code: error.code || 'NAI_ERROR', message: error.message };
  }
  return {
    status: 500,
    code: 'INTERNAL_ERROR',
    message: error?.message || '服务内部发生未知错误。',
  };
}

/* LLM 调用与输出解析 ----------------------------------------------------- */

function buildOpenAiChatUrl(baseUrl) {
  const base = assertHttpUrl(baseUrl, 'LLM Base URL').replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(base)) return base;
  return `${base}/chat/completions`;
}

function buildOpenAiModelsUrl(baseUrl) {
  const base = assertHttpUrl(baseUrl, 'LLM Base URL').replace(/\/+$/, '');
  const root = base.replace(/\/chat\/completions$/i, '');
  if (/\/models$/i.test(root)) return root;
  return `${root}/models`;
}

function extractModelList(payload) {
  const rows = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.data)
      ? payload.data
      : Array.isArray(payload?.models)
        ? payload.models
        : [];
  const models = [];
  for (const row of rows) {
    const raw = typeof row === 'string' ? row : row?.id ?? row?.name ?? row?.model;
    if (typeof raw !== 'string') continue;
    const id = raw.trim().replace(/^models\//i, '').slice(0, 200);
    if (!id || models.includes(id)) continue;
    models.push(id);
    if (models.length >= 300) break;
  }
  models.sort((a, b) => a.localeCompare(b));
  return models;
}

async function fetchLlmModels({ baseUrl, apiKey }) {
  if (!apiKey) throw new AppError('请先填写 LLM API Key 再拉取模型。', 400, 'LLM_API_KEY_MISSING');
  if (!baseUrl) throw new AppError('请先填写 LLM Base URL 再拉取模型。', 400, 'LLM_BASE_URL_MISSING');

  const url = buildOpenAiModelsUrl(baseUrl);
  let response;
  try {
    response = await axios.get(url, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      timeout: MODEL_LIST_TIMEOUT_MS,
      validateStatus: () => true,
    });
  } catch (error) {
    throw cleanAxiosNetworkMessage('LLM', error);
  }

  if (response.status < 200 || response.status >= 300) {
    const detail = extractApiErrorDetail(response.data);
    let hint = '拉取模型列表失败';
    if (response.status === 401 || response.status === 403) hint = 'LLM API Key 无效或无权限';
    else if (response.status === 404) hint = '模型列表接口不存在，请检查 Base URL';
    else if (response.status === 429) hint = 'LLM 请求频率或额度受限';
    else if (response.status >= 500) hint = 'LLM 服务暂时不可用';
    throw new AppError(
      `${hint}（HTTP ${response.status}）${detail ? `：${detail}` : ''}`,
      502,
      'LLM_MODELS_ERROR',
    );
  }

  const models = extractModelList(response.data);
  if (models.length === 0) {
    throw new AppError('接口没有返回可用的模型列表。', 502, 'LLM_NO_MODELS');
  }
  return models;
}

function normalizeLlmTags(rawContent) {
  if (typeof rawContent !== 'string' || !rawContent.trim()) {
    throw new AppError('LLM 返回了空内容，未获得可用标签。', 502, 'LLM_EMPTY_RESPONSE');
  }

  let text = rawContent.replace(/\r\n?/g, '\n').trim();
  text = text.replace(/```[a-zA-Z0-9_-]*\s*/g, '').replace(/```/g, '');
  text = text.replace(/\*\*/g, '');
  text = text.replace(/^(?:sure[,!:]?\s*|certainly[,!:]?\s*)/i, '');
  text = text.replace(/^(?:here (?:are|is)[^\n:：]*|tags?|danbooru tags?|标签|英文标签)\s*[:：]\s*/i, '');

  const tags = [];
  for (const line of text.split('\n')) {
    let current = line.trim();
    if (!current) continue;
    current = current.replace(/^(?:[-*•·]|\d+[.)、])\s*/, '');

    for (const piece of current.split(/[,，]/)) {
      const tag = piece
        .trim()
        .replace(/^["'`“”]+|["'`“”]+$/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (tag) tags.push(tag);
    }
  }

  const result = tags.join(', ').trim();
  if (!result) throw new AppError('无法从 LLM 输出中解析标签。', 502, 'LLM_INVALID_RESPONSE');
  if (result.length > 8_000) {
    throw new AppError('LLM 返回的标签过长，请检查 System Prompt 或更换模型。', 502, 'LLM_RESPONSE_TOO_LONG');
  }
  return result;
}

function parseLlmOutput(rawContent, userText, { maxCharacters = 6 } = {}) {
  if (typeof rawContent !== 'string' || !rawContent.trim()) {
    throw new AppError('LLM 返回了空内容，未获得可用标签。', 502, 'LLM_EMPTY_RESPONSE');
  }

  let text = rawContent.replace(/\r\n?/g, '\n').trim();
  text = text.replace(/```[a-zA-Z0-9_-]*\s*/g, '').replace(/```/g, '');

  const structured = parseStructuredOutput(text, { maxCharacters });
  if (structured) {
    return {
      title: cleanRecordTitle(structured.title) || fallbackRecordTitle(userText, structured.scene),
      tags: structured.scene,
      characters: structured.characters,
      negative: structured.negative,
      structured: true,
    };
  }

  const jsonStart = text.indexOf('{');
  const jsonEnd = text.lastIndexOf('}');
  if (jsonStart >= 0 && jsonEnd > jsonStart) {
    try {
      const parsed = JSON.parse(text.slice(jsonStart, jsonEnd + 1));
      if (isPlainObject(parsed) && (parsed.tags !== undefined || parsed.title !== undefined)) {
        const rawTags = Array.isArray(parsed.tags)
          ? parsed.tags.join(', ')
          : typeof parsed.tags === 'string'
            ? parsed.tags
            : '';
        const tags = normalizeLlmTags(rawTags);
        const title = cleanRecordTitle(parsed.title) || fallbackRecordTitle(userText, tags);
        return { title, tags, characters: [], negative: '', structured: false };
      }
    } catch {
      // fall through
    }
  }

  let tagText = text;
  const titleMatch = tagText.match(/(?:^|\n)\s*(?:TITLE|Title|标题)\s*[:：]\s*([^\n]+)/);
  let title = '';
  if (titleMatch) {
    title = cleanRecordTitle(titleMatch[1]);
    tagText = tagText.replace(titleMatch[0], '\n');
  }

  const tagsMatch = tagText.match(/(?:^|\n)\s*(?:TAGS|Tags|标签|英文标签)\s*[:：]\s*/);
  if (tagsMatch) tagText = tagText.slice(tagsMatch.index + tagsMatch[0].length);

  const tags = normalizeLlmTags(tagText);
  return {
    title: title || fallbackRecordTitle(userText, tags),
    tags,
    characters: [],
    negative: '',
    structured: false,
  };
}

function mergeSystemMessages(messages) {
  const merged = [];
  for (const message of messages) {
    const previous = merged[merged.length - 1];
    if (message.role === 'system' && previous?.role === 'system') {
      previous.content = `${previous.content}\n\n${message.content}`;
      continue;
    }
    merged.push({ ...message });
  }
  return merged;
}

function buildChatMessages(llm, userText, { titleHint = '', extraSystemBlock = '' } = {}) {
  const before = [];
  const after = [];
  let injectedViaPlaceholder = false;
  const extraTrimmed = String(extraSystemBlock || '').trim();

  for (const block of llm.promptBlocks) {
    if (!block.enabled) continue;
    let content = block.content.trim();
    if (!content) continue;
    if (extraTrimmed && content.includes('{{ATELIER_CONTEXT}}')) {
      content = content.replace(/\{\{ATELIER_CONTEXT\}\}/g, extraTrimmed);
      injectedViaPlaceholder = true;
    }
    const message = { role: block.role, content };
    if (block.position === 'after') after.push(message);
    else before.push(message);
  }

  if (extraTrimmed && !injectedViaPlaceholder) {
    before.push({ role: 'system', content: extraTrimmed });
  }

  const userContent = titleHint ? `${userText}\n\n${titleHint}` : userText;
  return mergeSystemMessages([...before, { role: 'user', content: userContent }, ...after]);
}

function shouldInjectRuntimeContext(llm, runtime = {}) {
  const enabledBlocks = (Array.isArray(llm.promptBlocks) ? llm.promptBlocks : []).filter(
    (b) => b && b.enabled !== false && String(b.content || '').trim(),
  );
  const hasSkills = Array.isArray(runtime.skills) && runtime.skills.length > 0;
  const hasChars = Array.isArray(runtime.studioCharacters) && runtime.studioCharacters.length > 0;
  const hasRefs = Array.isArray(runtime.references) && runtime.references.length > 0;
  const hasI2i = Boolean(runtime.img2img && runtime.img2img.enabled !== false);

  if (enabledBlocks.length === 0 && !hasSkills && !hasChars) {
    return false;
  }
  if (hasSkills || hasChars || hasRefs || hasI2i) return true;

  const activePresetId = String(llm.activePromptPresetId || '').trim();
  if (activePresetId.startsWith('builtin-atelier-')) return true;

  return enabledBlocks.some(
    (b) =>
      b.content.includes('{{ATELIER_CONTEXT}}') ||
      b.content.includes('<atelier_context>') ||
      b.content.includes('你是 NAI Atelier 的首席视觉导演'),
  );
}

function blocksAlreadyHaveModelSpecificGuide(blocks = [], capabilities = null) {
  const family = capabilities?.family || '';
  const text = (Array.isArray(blocks) ? blocks : [])
    .filter((b) => b && b.enabled !== false && typeof b.content === 'string')
    .map((b) => b.content)
    .join('\n');
  if (family === 'v5' && text.includes('## NovelAI V5 专属混合语法指南')) return true;
  if ((family === 'v4.5' || family === 'v4') && text.includes('## NovelAI V4.5 专属精炼 Tag 指南')) {
    return true;
  }
  return false;
}

async function requestLlmCompletion(llm, messages, signal, { maxTokensOverride = 0 } = {}) {
  if (!llm.apiKey) {
    throw new AppError('请先在设置中填写 LLM API Key。', 400, 'LLM_API_KEY_MISSING');
  }
  const url = buildOpenAiChatUrl(llm.baseUrl);
  let response;
  try {
    response = await axios.post(
      url,
      {
        model: llm.model,
        messages,
        temperature: llm.temperature,
        top_p: llm.topP,
        max_tokens: maxTokensOverride > 0 ? Math.max(llm.maxTokens, maxTokensOverride) : llm.maxTokens,
        ...(llm.reasoningEffort ? { reasoning_effort: llm.reasoningEffort } : {}),
        stream: false,
      },
      {
        headers: {
          Authorization: `Bearer ${llm.apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        timeout: llm.timeoutSeconds * 1000,
        ...(signal ? { signal } : {}),
        validateStatus: () => true,
      },
    );
  } catch (error) {
    if (isCancelError(error)) throw canceledError();
    throw cleanAxiosNetworkMessage('LLM', error, llm.timeoutSeconds);
  }

  if (response.status < 200 || response.status >= 300) {
    const detail = extractApiErrorDetail(response.data);
    let hint = 'LLM 请求失败';
    if (response.status === 401 || response.status === 403) hint = 'LLM API Key 无效或无权限';
    else if (response.status === 404) hint = 'LLM 接口地址或模型不存在';
    else if (response.status === 429) hint = 'LLM 请求频率或额度受限';
    else if (response.status >= 500) hint = 'LLM 服务暂时不可用';
    throw new AppError(
      `${hint}（HTTP ${response.status}）${detail ? `：${detail}` : ''}`,
      502,
      'LLM_UPSTREAM_ERROR',
    );
  }

  const content = response.data?.choices?.[0]?.message?.content;
  let text = '';
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .map((part) => (typeof part?.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('\n');
  }

  if (!text.trim()) {
    const finishReason = response.data?.choices?.[0]?.finish_reason;
    throw new AppError(
      `LLM 未返回文本内容${finishReason ? `（finish_reason: ${finishReason}）` : ''}。`,
      502,
      'LLM_EMPTY_RESPONSE',
    );
  }
  return text;
}

async function generateTagsWithOpenAi(
  llm,
  userText,
  signal,
  { maxCharacters = 6, runtime = null } = {},
) {
  const enabledBlocks = (Array.isArray(llm.promptBlocks) ? llm.promptBlocks : []).filter(
    (b) => b && b.enabled !== false && String(b.content || '').trim(),
  );

  const contractEmbedded = hasEmbeddedOutputContract(enabledBlocks, Boolean(llm.structuredOutput));
  const titleHint = contractEmbedded
    ? ''
    : llm.structuredOutput
      ? `${STRUCTURED_FORMAT_HINT}\n\n${TITLE_FORMAT_HINT}`
      : TITLE_FORMAT_HINT;

  let extraSystemBlock = '';
  if (runtime && shouldInjectRuntimeContext(llm, runtime)) {
    const skillsBlock = buildCreativeSkillsBlock(runtime.skills);
    const includeModelSyntax = !blocksAlreadyHaveModelSpecificGuide(
      enabledBlocks,
      runtime.capabilities,
    );
    const contextBlock = buildRuntimeContextBlock({
      capabilities: runtime.capabilities,
      novai: runtime.novai,
      studioCharacters: runtime.studioCharacters,
      references: runtime.references,
      img2img: runtime.img2img,
      includeModelSyntax,
    });
    extraSystemBlock = [skillsBlock, contextBlock].filter(Boolean).join('\n\n');
  }

  const messages = buildChatMessages(llm, userText, { titleHint, extraSystemBlock });
  const text = await requestLlmCompletion(llm, messages, signal);
  const parsed = parseLlmOutput(text, userText, { maxCharacters });

  // 轻量 Agent 单次自愈回路：仅当开启结构化、模型确实尝试输出 JSON（含 `{`）但语法严重损坏无法解析时，做 1 次定向纠错重试
  if (llm.structuredOutput && !parsed.structured && text.includes('{')) {
    try {
      const retryMessages = [
        ...messages,
        { role: 'assistant', content: text.slice(0, 1500) },
        {
          role: 'user',
          content:
            '上一条响应的 JSON 语法不合法。请立即修复并只输出一个合法 JSON 对象（包含 title, scene, characters, negative 字段），不要使用 Markdown 代码围栏，也不要附加任何解释。',
        },
      ];
      const retriedText = await requestLlmCompletion(llm, retryMessages, signal);
      const retriedParsed = parseLlmOutput(retriedText, userText, { maxCharacters });
      if (retriedParsed.structured) return retriedParsed;
    } catch (retryErr) {
      if (isCancelError(retryErr)) throw canceledError();
      // 重试网络异常时不阻断主流程，优雅降级回首次文本解析结果
    }
  }

  return parsed;
}

async function generateComicPlanWithOpenAi(
  llm,
  {
    synopsis,
    format,
    panelCount,
    sceneAnchor,
    styleTags = '',
    hasStyleReference = false,
    capabilities = null,
    castCharacters,
  },
  signal,
) {
  const messages = buildComicPlannerMessages({
    synopsis,
    format,
    panelCount,
    sceneAnchor,
    styleTags,
    hasStyleReference,
    capabilities,
    castCharacters,
  });
  const text = await requestLlmCompletion(llm, messages, signal, { maxTokensOverride: 3000 });
  const parsed = parseComicPlanOutput(text, {
    maxPanels: format === '4koma' ? 4 : 12,
    maxCharacters: capabilities?.supportsCharacterPrompts ? capabilities.maxCharacters : 6,
  });
  if (!parsed) {
    throw new AppError(
      'LLM 返回的分镜脚本不是有效的 JSON 结构，请重试或换用支持长 JSON 输出的模型。',
      502,
      'COMIC_PLAN_PARSE_FAILED',
    );
  }
  return parsed;
}

/* NovelAI ZIP 解包 ------------------------------------------------------- */

function looksLikeJson(buffer) {
  if (!Buffer.isBuffer(buffer)) return false;
  const head = buffer.toString('utf8', 0, Math.min(buffer.length, 64)).trimStart();
  return head.startsWith('{') || head.startsWith('[');
}

function extractImageFromNaiResponse(raw, contentType = '') {
  if (!Buffer.isBuffer(raw) || raw.length === 0) {
    throw new AppError('NovelAI 返回了空响应。', 502, 'NAI_EMPTY_RESPONSE');
  }

  const directExtension = detectImageExtension(raw);
  if (directExtension) {
    return { buffer: raw, extension: directExtension, mode: 'image' };
  }

  if (String(contentType).includes('application/json') || looksLikeJson(raw)) {
    const detail = extractApiErrorDetail(raw);
    throw new AppError(`NovelAI 返回了错误信息${detail ? `：${detail}` : '。'}`, 502, 'NAI_ERROR_RESPONSE');
  }

  let zip;
  try {
    zip = new AdmZip(raw);
  } catch {
    throw new AppError(
      '无法解析 NovelAI 响应：返回内容既不是 ZIP 也不是图片。',
      502,
      'NAI_INVALID_RESPONSE',
    );
  }

  const entries = zip
    .getEntries()
    .filter((entry) => !entry.isDirectory)
    .filter((entry) => /\.(png|jpe?g|webp)$/i.test(entry.entryName))
    .sort((a, b) => a.entryName.localeCompare(b.entryName, undefined, { numeric: true }));

  if (entries.length === 0) {
    throw new AppError('NovelAI ZIP 响应中没有找到 PNG/JPEG/WebP 图片。', 502, 'NAI_ZIP_NO_IMAGE');
  }

  const entry = entries[0];
  const data = entry.getData();
  if (data.length > 96 * 1024 * 1024) {
    throw new AppError('NovelAI 返回的图片过大，已拒绝保存。', 502, 'NAI_IMAGE_TOO_LARGE');
  }

  const extension =
    detectImageExtension(data) ||
    (entry.entryName.toLowerCase().endsWith('.png')
      ? 'png'
      : entry.entryName.toLowerCase().endsWith('.webp')
        ? 'webp'
        : 'jpg');

  return { buffer: data, extension, mode: 'zip' };
}

/* 引擎工厂 --------------------------------------------------------------- */

function createEngine({ getConfig, galleryStore, assetsStore, comicsStore }) {
  const variantContextSignatures = new Map();

  function emitStage(onStage, payload) {
    try {
      onStage?.(payload);
    } catch (error) {
      console.warn('[stream] 阶段事件发送失败：', error.message);
    }
  }

  function computeLlmContextSignature(llm, skills, studioCharacters) {
    const blocksSig = (Array.isArray(llm.promptBlocks) ? llm.promptBlocks : [])
      .filter((b) => b && b.enabled !== false)
      .map((b) => `${b.role}:${b.position}:${b.content}`)
      .join('|');
    const charsSig = (Array.isArray(studioCharacters) ? studioCharacters : [])
      .filter((c) => c && c.enabled !== false)
      .map((c) => `${c.characterId || ''}:${c.name || ''}:${c.outfitId || ''}:${c.prompt || ''}`)
      .join('|');
    return JSON.stringify({
      preset: llm.activePromptPresetId || '',
      structured: Boolean(llm.structuredOutput),
      skills: normalizeSkillIds(skills),
      blocksSig,
      charsSig,
    });
  }

  /** 为 `<atelier_context>` 提取工坊当前已选角色的标准名、别名、锁定外貌与服装参考状态。 */
  function describeStudioCharactersForContext(rawCharacters = []) {
    return (Array.isArray(rawCharacters) ? rawCharacters : [])
      .filter((char) => char && char.enabled !== false && (char.name || char.prompt || char.characterId))
      .map((char) => {
        const libChar =
          (char.characterId && assetsStore.findCharacter(char.characterId)) ||
          (char.name && assetsStore.findCharacter(char.name)) ||
          null;
        if (!libChar) {
          return {
            name: char.name || '出场角色',
            aliases: [],
            center: char.center || null,
            lockedBasePrompt: char.prompt || '',
            hasOutfitReference: false,
          };
        }
        const slot = assetsStore.buildCharacterSlotFromLibrary(libChar, {
          outfitId: char.outfitId || '',
          extraPrompt: char.prompt || '',
          center: char.center || null,
        });
        return {
          characterId: libChar.id,
          name: libChar.name,
          aliases: Array.isArray(libChar.aliases) ? libChar.aliases : [],
          center: slot.center,
          lockedBasePrompt: slot.prompt,
          hasOutfitReference: Boolean(
            slot.outfitReferenceAssetId || (slot.referenceAssetId && slot.preferSameOutfit),
          ),
        };
      });
  }

  /**
   * 融合「角色库设定」到一组出场角色，并收集这些角色绑定的 Character / Outfit 精确参考图引用。
   */
  function enrichCharactersWithLibrary(rawCharacters = [], { collectBoundReferences = true } = {}) {
    const boundRefs = [];
    const enriched = (Array.isArray(rawCharacters) ? rawCharacters : []).map((char) => {
      const libChar =
        (char.characterId && assetsStore.findCharacter(char.characterId)) ||
        (char.name && assetsStore.findCharacter(char.name)) ||
        null;
      if (!libChar) return char;

      const slot = assetsStore.buildCharacterSlotFromLibrary(libChar, {
        outfitId: char.outfitId || '',
        extraPrompt: char.prompt || '',
        center: char.center || null,
      });

      if (collectBoundReferences) {
        if (slot.referenceAssetId) {
          boundRefs.push({
            assetId: slot.referenceAssetId,
            name: `${libChar.name} · 角色参考`,
            mode: 'character',
            preferSameOutfit: Boolean(slot.preferSameOutfit && !slot.outfitReferenceAssetId),
            strength: slot.referenceStrength || 1,
            enabled: true,
          });
        }
        if (slot.outfitReferenceAssetId) {
          boundRefs.push({
            assetId: slot.outfitReferenceAssetId,
            name: `${libChar.name} · 服装参考`,
            mode: 'outfit',
            preferSameOutfit: true,
            strength: 1,
            enabled: true,
          });
        }
      }

      return {
        ...char,
        characterId: libChar.id,
        outfitId: slot.outfitId,
        name: libChar.name,
        aliases: Array.isArray(libChar.aliases) ? [...libChar.aliases] : [],
        prompt: slot.prompt,
        uc: dedupeTags([...promptTags(slot.uc), ...promptTags(char.uc)]).join(', '),
        center: slot.center,
      };
    });

    return { characters: enriched, boundReferences: boundRefs };
  }

  /**
   * 轻量 Agent 后处理：将「工坊已选角色槽（含选定换装 outfitId 与手动补充词）」与「LLM 输出角色」智能对齐归并。
   * - 支持标准名、角色库 aliases 别名，以及单角色代词/泛称（如用户写“她”，LLM 输出“少女”）自动对齐；
   * - 完整保留工坊选定的换装 outfitId 与 2D 拖拽坐标，且仅为实际出场的角色挂载参考图（不浪费 Anlas）。
   */
  function alignCharactersForRender(
    studioCharacters = [],
    llmCharacters = [],
    { collectBoundReferences = true } = {},
  ) {
    const activeStudio = (Array.isArray(studioCharacters) ? studioCharacters : []).filter(
      (c) => c && c.enabled !== false && (c.name || c.prompt || c.characterId),
    );
    const activeLlm = (Array.isArray(llmCharacters) ? llmCharacters : []).filter(
      (c) => c && typeof c === 'object' && c.prompt,
    );

    if (activeLlm.length === 0) {
      const enrichedStudio = enrichCharactersWithLibrary(activeStudio, { collectBoundReferences });
      return {
        configCharacters: enrichedStudio.characters,
        llmCharacters: [],
        boundReferences: enrichedStudio.boundReferences,
      };
    }

    const studioMeta = activeStudio.map((slot) => {
      const libChar =
        (slot.characterId && assetsStore.findCharacter(slot.characterId)) ||
        (slot.name && assetsStore.findCharacter(slot.name)) ||
        null;
      return {
        slot,
        libChar,
        canonicalName: libChar ? libChar.name : String(slot.name || '').trim(),
        aliases: libChar && Array.isArray(libChar.aliases) ? libChar.aliases : [],
      };
    });

    const usedStudioIndices = new Set();
    const alignedLlm = [];
    const boundRefs = [];

    const matchStudioIndex = (llmChar) => {
      const key = String(llmChar.name || '').trim().toLowerCase();
      if (key) {
        const exactIdx = studioMeta.findIndex((entry, idx) => {
          if (usedStudioIndices.has(idx)) return false;
          if (entry.canonicalName.toLowerCase() === key) return true;
          if (String(entry.slot.name || '').trim().toLowerCase() === key) return true;
          return entry.aliases.some((a) => String(a || '').trim().toLowerCase() === key);
        });
        if (exactIdx >= 0) return exactIdx;
      }
      // 单主角代词/泛称兜底对齐：工坊明确选了 1 个角色，LLM 也输出了 1 个角色且未命中其他库内专属角色
      if (studioMeta.length === 1 && activeLlm.length === 1 && !usedStudioIndices.has(0)) {
        const otherLib = key ? assetsStore.findCharacter(llmChar.name) : null;
        if (!otherLib || otherLib.id === studioMeta[0].libChar?.id) {
          return 0;
        }
      }
      return -1;
    };

    for (const llmChar of activeLlm) {
      const matchedIdx = matchStudioIndex(llmChar);
      if (matchedIdx >= 0) {
        usedStudioIndices.add(matchedIdx);
        const { slot, libChar, canonicalName, aliases } = studioMeta[matchedIdx];
        const studioHasCustomCenter =
          slot.center &&
          (Math.abs(Number(slot.center.x ?? 0.5) - 0.5) > 0.001 ||
            Math.abs(Number(slot.center.y ?? 0.5) - 0.5) > 0.001);
        const resolvedCenter = studioHasCustomCenter
          ? slot.center
          : llmChar.center || slot.center || libChar?.defaultCenter || null;

        if (libChar) {
          const combinedExtra = dedupeTags([
            ...promptTags(slot.prompt),
            ...promptTags(llmChar.prompt),
          ]).join(', ');
          const built = enrichCharactersWithLibrary(
            [
              {
                ...slot,
                characterId: libChar.id,
                outfitId: slot.outfitId || llmChar.outfitId || '',
                name: libChar.name,
                prompt: combinedExtra,
                uc: dedupeTags([...promptTags(slot.uc), ...promptTags(llmChar.uc)]).join(', '),
                center: resolvedCenter,
              },
            ],
            { collectBoundReferences },
          );
          alignedLlm.push(...built.characters);
          boundRefs.push(...built.boundReferences);
        } else {
          alignedLlm.push({
            ...llmChar,
            name: canonicalName || llmChar.name,
            aliases,
            prompt: dedupeTags([...promptTags(slot.prompt), ...promptTags(llmChar.prompt)]).join(', '),
            uc: dedupeTags([...promptTags(slot.uc), ...promptTags(llmChar.uc)]).join(', '),
            center: resolvedCenter,
          });
        }
      } else {
        const built = enrichCharactersWithLibrary([llmChar], { collectBoundReferences });
        alignedLlm.push(...built.characters);
        boundRefs.push(...built.boundReferences);
      }
    }

    // 保留未出场配置角色（不收其参考图）供 compilePrompt 输出标准“未提及已跳过”诊断提示
    const configPreview = enrichCharactersWithLibrary(activeStudio, {
      collectBoundReferences: false,
    }).characters;

    return {
      configCharacters: configPreview,
      llmCharacters: alignedLlm,
      boundReferences: boundRefs,
    };
  }

  /** 解析 Img2Img 输入（支持直接传 imageBase64，或引用画廊已有作品 sourceHistoryId / 参考图 sourceAssetId）。 */
  async function hydrateImg2Img(rawImg2Img) {
    if (!isPlainObject(rawImg2Img) || rawImg2Img.enabled === false) return null;
    if (rawImg2Img.imageBase64 || rawImg2Img.image) {
      return { ...rawImg2Img };
    }
    if (rawImg2Img.sourceHistoryId) {
      const item = galleryStore.findHistoryItem(asString(rawImg2Img.sourceHistoryId));
      if (!item) throw new AppError('图生图引用的原作品不存在。', 404, 'HISTORY_NOT_FOUND');
      const found = await galleryStore.findExistingOutputPath(item);
      if (!found) throw new AppError('图生图引用的原图文件已丢失。', 404, 'HISTORY_FILE_MISSING');
      const buf = await fs.readFile(found.absolutePath);
      return { ...rawImg2Img, imageBase64: buf.toString('base64') };
    }
    if (rawImg2Img.sourceAssetId) {
      const hydrated = await assetsStore.hydrateReferencesForGeneration([
        { assetId: rawImg2Img.sourceAssetId, enabled: true },
      ]);
      if (hydrated[0]?.imageBase64) {
        return { ...rawImg2Img, imageBase64: hydrated[0].imageBase64 };
      }
    }
    return null;
  }

  /** 合并去重多来源参考图（按 assetId 或 imageBase64 前缀去重），再水合为磁盘 Base64。 */
  async function collectAndHydrateReferences(refLists, capabilities) {
    const combined = [];
    const seen = new Set();
    for (const list of refLists) {
      for (const item of Array.isArray(list) ? list : []) {
        if (!isPlainObject(item) || item.enabled === false) continue;
        const resolvedAssetId = asString(item.assetId ?? item.referenceAssetId, '').trim();
        const normalizedItem = resolvedAssetId ? { ...item, assetId: resolvedAssetId } : item;
        const key = resolvedAssetId
          ? `asset:${resolvedAssetId}:${normalizedItem.mode || ''}`
          : normalizedItem.imageBase64
            ? `b64:${String(normalizedItem.imageBase64).slice(0, 64)}:${normalizedItem.mode || ''}`
            : '';
        if (!key || seen.has(key)) continue;
        seen.add(key);
        combined.push(normalizedItem);
      }
    }
    if (combined.length === 0) return [];
    // 若是自动来自角色库的绑定参考，但当前模型不支持 Precise Reference（如 V5 Medium / V3），仅跳过不阻断生图
    const hydrated = await assetsStore.hydrateReferencesForGeneration(combined);
    if (!capabilities.supportsPreciseReference) {
      const hasExplicit = hydrated.some((item) => !item._autoBound);
      if (!hasExplicit) return [];
    }
    return hydrated;
  }

  function planRender(novai, { tags = '', characters = [], negative = '' } = {}) {
    const capabilities = resolveCapabilities(novai.model);
    const compiled = compilePrompt({
      novai,
      capabilities,
      tags,
      characters,
      extraNegative: negative,
    });
    for (const warning of compiled.warnings) {
      console.warn(`[prompt] ${warning}`);
    }
    return { capabilities, compiled };
  }

  async function renderWithNovelAi(
    novai,
    plan,
    onStage = () => {},
    { albumId = null, references = [], img2img = null, signal } = {},
  ) {
    if (!novai.apiKey) {
      throw new AppError('请先在设置里填写 NovelAI API Key。', 400, 'NAI_API_KEY_MISSING');
    }

    const capabilities = plan?.capabilities || resolveCapabilities(novai.model);
    const compiled = plan?.compiled || {
      positive: String(plan || ''),
      negative: novai.negativePrompt,
      characters: [],
      warnings: [],
    };
    if (
      !compiled.positive.trim() &&
      (!Array.isArray(compiled.characters) || compiled.characters.length === 0)
    ) {
      throw new AppError('最终提示词为空，请检查基础提示词与 LLM 输出。', 400, 'EMPTY_PROMPT');
    }

    const seed = novai.seed >= 0 ? novai.seed : randomSeed();
    const request = buildGenerationPayload({
      novai,
      compiled,
      capabilities,
      seed,
      references,
      img2img,
    });
    const isV5 = request.transport === 'msgpack-stream';
    const action = request.payload?.action || 'generate';
    const refCount = Array.isArray(references) ? references.length : 0;

    emitStage(onStage, {
      stage: 'nai',
      message: isV5
        ? `正在调用 NovelAI（V5 流式${action === 'img2img' ? ' · 图生图' : ''}${refCount ? ` · ${refCount} 张精确参考` : ''}）…`
        : `正在调用 NovelAI 生图${action === 'img2img' ? '（图生图）' : ''}…`,
      progress: 45,
    });

    const startedAt = Date.now();
    let lastFrameAt = 0;
    let result;
    try {
      result = await requestImage({
        novai,
        request,
        capabilities,
        signal,
        onRetry: ({ attempt, delayMs, error }) => {
          emitStage(onStage, {
            stage: 'nai',
            message: `NovelAI 返回 ${error?.status || error?.code || '错误'}，${Math.round(delayMs / 1000)}s 后进行第 ${attempt} 次重试…`,
            progress: 46,
          });
        },
        onFrame: (event, info) => {
          const eventType = event?.type || event?.eventType || event?.event_type;
          if (eventType !== 'intermediate') return;
          const now = Date.now();
          if (now - lastFrameAt < 800) return;
          lastFrameAt = now;
          emitStage(onStage, {
            stage: 'nai',
            message: `NovelAI 正在生成…（已收到 ${info?.frameCount ?? 1} 个中间帧）`,
            progress: 55,
          });
        },
      });
    } catch (error) {
      await galleryStore.pushNaiDiagnostic({
        at: new Date().toISOString(),
        ok: false,
        model: novai.model,
        action,
        references: refCount,
        transport: request.transport,
        endpoint: request.endpointPath,
        code: error?.code || 'UNKNOWN',
        status: error?.status ?? null,
        detail: error?.detail || '',
        message: error?.message || '',
        elapsedMs: Date.now() - startedAt,
      });
      throw error;
    }

    let image;
    if (result.image) {
      image = { buffer: result.image, extension: 'png' };
    } else {
      emitStage(onStage, {
        stage: 'unzip',
        message: '正在从 NovelAI 响应中解出图片…',
        progress: 82,
      });
      image = extractImageFromNaiResponse(result.buffer, result.meta?.contentType || '');
    }

    const filename = galleryStore.makeOutputFilename(image.extension);
    const relativePath = galleryStore.relativePathForAlbum(albumId, filename);
    const absolutePath = galleryStore.resolveOutputPath(relativePath);

    emitStage(onStage, {
      stage: 'save',
      message: albumId ? '正在保存图片到画册文件夹…' : '正在保存图片到本地 outputs/…',
      progress: 94,
    });

    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    await fs.writeFile(absolutePath, image.buffer);

    await galleryStore.pushNaiDiagnostic({
      at: new Date().toISOString(),
      ok: true,
      model: novai.model,
      action,
      references: refCount,
      transport: request.transport,
      endpoint: request.endpointPath,
      bytes: image.buffer.length,
      frames: result.meta?.frames ?? 1,
      imageParts: result.meta?.imageParts ?? 0,
      attempts: result.attempts ?? 1,
      characters: compiled.characters?.length ?? 0,
      warnings: compiled.warnings?.length ?? 0,
      seed,
      elapsedMs: Date.now() - startedAt,
    });

    return {
      filename,
      relativePath,
      albumId,
      seed,
      action,
      referenceCount: refCount,
      meta: result.meta,
      compiled,
    };
  }

  /* 任务 1：文生图 / 直出 Tag / 图生图 / 带精确参考生成 ------------------ */

  async function runGeneration(
    userText,
    onStage = () => {},
    { albumId = null, options = {}, signal } = {},
  ) {
    const startedAt = Date.now();
    const cfg = clone(getConfig());
    const text = asString(userText, '').trim();
    const opts = isPlainObject(options) ? options : {};

    const novai = isPlainObject(opts.overrides)
      ? normalizeConfig({ novelai: { ...cfg.novelai, ...opts.overrides } }).novelai
      : cfg.novelai;

    if (Array.isArray(opts.characters)) {
      novai.characters = normalizeCharacters(opts.characters);
    }

    if (!novai.apiKey) {
      throw new AppError('还没有配置 NovelAI API Key，请先填写并保存。', 400, 'NAI_API_KEY_MISSING');
    }

    const targetAlbumId = galleryStore.resolveTargetAlbumId(albumId);
    const capabilities = resolveCapabilities(novai.model);
    const skipLlm = opts.skipLlm === true;
    const effectiveSkills = Array.isArray(opts.skills)
      ? normalizeSkillIds(opts.skills)
      : normalizeSkillIds(cfg.llm.activeSkills);
    const explicitRefs = Array.isArray(opts.references) ? opts.references : novai.activeReferences;
    const studioCharDescriptors = describeStudioCharactersForContext(novai.characters);
    const currentContextSig = computeLlmContextSignature(
      cfg.llm,
      effectiveSkills,
      novai.characters,
    );

    let record = null;
    let variant = null;

    if (skipLlm) {
      const manualChars = Array.isArray(opts.characters) ? normalizeCharacters(opts.characters) : [];
      ({ record, variant } = await galleryStore.createRecordWithVariant(text || '直出 Tag 生成', {
        title: fallbackRecordTitle(text, text),
        llmTags: text,
        characters: manualChars,
        structured: manualChars.length > 0,
        source: 'manual',
        llmModel: 'direct-tags',
      }));
    } else {
      record = galleryStore.findRecordByText(text);
      variant = record?.variants?.[record.variants.length - 1] || null;
      const prevSig = variant ? variantContextSignatures.get(variant.id) : null;
      const contextChanged =
        Boolean(variant) &&
        (Boolean(variant.structured) !== Boolean(cfg.llm.structuredOutput) ||
          (prevSig !== undefined && prevSig !== null && prevSig !== currentContextSig));

      const usedExistingVariant = Boolean(
        !opts.forceNewVariant &&
          !contextChanged &&
          record &&
          variant &&
          (variant.llmTags || (Array.isArray(variant.characters) && variant.characters.length > 0)),
      );

      if (!usedExistingVariant) {
        if (!cfg.llm.apiKey) {
          throw new AppError('还没有配置 LLM API Key，请先填写并保存（或开启「跳过 LLM 直出 Tag」）。', 400, 'LLM_API_KEY_MISSING');
        }
        emitStage(onStage, {
          stage: 'llm',
          message: '正在请求 LLM 生成视觉提示词…',
          progress: 15,
        });

        const generated = await generateTagsWithOpenAi(cfg.llm, text, signal, {
          maxCharacters: capabilities.maxCharacters,
          runtime: {
            capabilities,
            novai,
            skills: effectiveSkills,
            studioCharacters: studioCharDescriptors,
            references: explicitRefs,
            img2img: opts.img2img || null,
          },
        });
        if (record) {
          variant = await galleryStore.appendRecordVariant(record, {
            title: generated.title,
            llmTags: generated.tags,
            characters: generated.characters,
            negative: generated.negative,
            structured: generated.structured,
            llmModel: cfg.llm.model,
          });
        } else {
          ({ record, variant } = await galleryStore.createRecordWithVariant(text, {
            title: generated.title,
            llmTags: generated.tags,
            characters: generated.characters,
            negative: generated.negative,
            structured: generated.structured,
            llmModel: cfg.llm.model,
          }));
        }
        if (variant?.id) {
          variantContextSignatures.set(variant.id, currentContextSig);
        }
      } else {
        if (variant?.id && !variantContextSignatures.has(variant.id)) {
          variantContextSignatures.set(variant.id, currentContextSig);
        }
        emitStage(onStage, {
          stage: 'nai',
          message: '已匹配到同名记录，沿用当前 Tag 版本生成新图…',
          progress: 25,
        });
      }
    }

    // 智能对齐归并工坊出场角色槽（含选定换装 outfitId）与 LLM 角色，并仅收集实际出场角色的参考图
    const aligned = alignCharactersForRender(novai.characters, variant.characters || []);
    novai.characters = aligned.configCharacters;

    const plan = planRender(novai, {
      tags: variant.llmTags,
      characters: aligned.llmCharacters,
      negative: variant.negative || '',
    });
    if (!plan.compiled.positive.trim() && plan.compiled.characters.length === 0) {
      throw new AppError('最终提示词为空，请检查基础提示词与 LLM 输出。', 400, 'EMPTY_PROMPT');
    }

    const autoBoundRefs = aligned.boundReferences.map((r) => ({ ...r, _autoBound: true }));
    const references = await collectAndHydrateReferences([explicitRefs, autoBoundRefs], capabilities);
    const img2img = await hydrateImg2Img(opts.img2img);

    const render = await renderWithNovelAi(novai, plan, onStage, {
      albumId: targetAlbumId,
      references,
      img2img,
      signal,
    });

    const recordItem = galleryStore.makeHistoryRecord({
      filename: render.filename,
      relativePath: render.relativePath,
      albumId: targetAlbumId,
      recordId: record.id,
      variantId: variant.id,
      userText: record.userText,
      prompt: render.compiled.positive,
      llmTags: variant.llmTags,
      characters: render.compiled.characters,
      negativePrompt: render.compiled.negative,
      promptWarnings: render.compiled.warnings,
      structured: variant.structured,
      action: render.action,
      referenceCount: render.referenceCount,
      novai,
      seed: render.seed,
      llmProvider: skipLlm ? 'direct' : 'openai',
      llmModel: variant.llmModel || cfg.llm.model,
      startedAt,
    });

    await galleryStore.addHistoryRecord(recordItem);
    record.updatedAt = new Date().toISOString();
    await galleryStore.persistRecords().catch((error) => {
      console.warn(`[records] 更新记录失败：${error.message}`);
    });
    await galleryStore.attachMetadataForItem(recordItem).catch((error) => {
      console.warn(`[metadata] 生成后写入元数据失败：${error.message}`);
    });
    return recordItem;
  }

  /* 任务 2：记录重 Roll Tags --------------------------------------------- */

  async function rerollRecordVariant(recordId, onStage = () => {}, { signal } = {}) {
    const cfg = clone(getConfig());
    const record = galleryStore.findRecordById(recordId);
    if (!record) throw new AppError('没有找到这条记录，可能已被清理。', 404, 'RECORD_NOT_FOUND');
    if (!record.userText) {
      throw new AppError('这条旧记录没有保存原始输入，无法重 roll Tags。', 400, 'RECORD_TEXT_MISSING');
    }
    if (!cfg.llm.apiKey) {
      throw new AppError('还没有配置 LLM API Key，请先填写并保存。', 400, 'LLM_API_KEY_MISSING');
    }

    emitStage(onStage, {
      stage: 'llm',
      message: '正在重新生成 Tag 版本…',
      progress: 30,
    });

    const capabilities = resolveCapabilities(cfg.novelai.model);
    const generated = await generateTagsWithOpenAi(cfg.llm, record.userText, signal, {
      maxCharacters: capabilities.maxCharacters,
      runtime: {
        capabilities,
        novai: cfg.novelai,
        skills: normalizeSkillIds(cfg.llm.activeSkills),
        studioCharacters: describeStudioCharactersForContext(cfg.novelai.characters),
        references: cfg.novelai.activeReferences,
      },
    });
    const variant = await galleryStore.appendRecordVariant(record, {
      title: generated.title,
      llmTags: generated.tags,
      characters: generated.characters,
      negative: generated.negative,
      structured: generated.structured,
      llmModel: cfg.llm.model,
    });
    if (variant?.id) {
      variantContextSignatures.set(
        variant.id,
        computeLlmContextSignature(cfg.llm, cfg.llm.activeSkills, cfg.novelai.characters),
      );
    }

    return {
      record: galleryStore.publicRecord(record),
      variant: clone(variant),
    };
  }

  /* 任务 3：从指定记录版本生图 ------------------------------------------- */

  async function renderRecordVariant(
    recordId,
    variantId,
    onStage = () => {},
    { albumId = null, signal } = {},
  ) {
    const startedAt = Date.now();
    const cfg = clone(getConfig());
    if (!cfg.novelai.apiKey) {
      throw new AppError('还没有配置 NovelAI API Key，请先填写并保存。', 400, 'NAI_API_KEY_MISSING');
    }

    const record = galleryStore.findRecordById(recordId);
    if (!record) throw new AppError('没有找到这条记录，可能已被清理。', 404, 'RECORD_NOT_FOUND');
    const variant = record.variants.find((entry) => entry.id === variantId);
    if (!variant) throw new AppError('没有找到这个 Tag 版本。', 404, 'VARIANT_NOT_FOUND');

    const targetAlbumId = galleryStore.resolveTargetAlbumId(albumId);
    const capabilities = resolveCapabilities(cfg.novelai.model);
    const aligned = alignCharactersForRender(cfg.novelai.characters, variant.characters || []);
    cfg.novelai.characters = aligned.configCharacters;

    const plan = planRender(cfg.novelai, {
      tags: variant.llmTags,
      characters: aligned.llmCharacters,
      negative: variant.negative || '',
    });
    if (!plan.compiled.positive.trim() && plan.compiled.characters.length === 0) {
      throw new AppError('最终提示词为空，请检查基础提示词与该 Tag 版本。', 400, 'EMPTY_PROMPT');
    }

    const autoBoundRefs = aligned.boundReferences.map((r) => ({ ...r, _autoBound: true }));
    const references = await collectAndHydrateReferences(
      [cfg.novelai.activeReferences, autoBoundRefs],
      capabilities,
    );

    const render = await renderWithNovelAi(cfg.novelai, plan, onStage, {
      albumId: targetAlbumId,
      references,
      signal,
    });

    const item = galleryStore.makeHistoryRecord({
      filename: render.filename,
      relativePath: render.relativePath,
      albumId: targetAlbumId,
      recordId: record.id,
      variantId: variant.id,
      userText: record.userText,
      prompt: render.compiled.positive,
      llmTags: variant.llmTags,
      characters: render.compiled.characters,
      negativePrompt: render.compiled.negative,
      promptWarnings: render.compiled.warnings,
      structured: variant.structured,
      action: render.action,
      referenceCount: render.referenceCount,
      novai: cfg.novelai,
      seed: render.seed,
      llmProvider: 'openai',
      llmModel: variant.llmModel || cfg.llm.model,
      startedAt,
    });

    await galleryStore.addHistoryRecord(item);
    record.updatedAt = new Date().toISOString();
    await galleryStore.persistRecords().catch(() => {});
    await galleryStore.attachMetadataForItem(item).catch(() => {});
    return item;
  }

  /* 任务 4：灯箱重画（支持角色微调覆盖 + 一键原图转 Img2Img 升格） -------- */

  async function rerenderFromHistory(historyId, options = {}, onStage = () => {}, { signal } = {}) {
    const startedAt = Date.now();
    const cfg = clone(getConfig());
    const body = isPlainObject(options) ? options : {};

    if (!cfg.novelai.apiKey) {
      throw new AppError('还没有配置 NovelAI API Key，请先填写并保存。', 400, 'NAI_API_KEY_MISSING');
    }

    const source = galleryStore.findHistoryItem(historyId);
    if (!source) throw new AppError('没有找到这条历史记录，可能已被清理。', 404, 'HISTORY_NOT_FOUND');

    const activeCharacters = Array.isArray(body.characters)
      ? normalizeCharacters(body.characters)
      : Array.isArray(source.characters)
        ? source.characters
        : [];
    const hasCharacters = activeCharacters.length > 0;

    if (!source.prompt && !hasCharacters) {
      throw new AppError('这条历史记录没有保存最终 Tag，无法重绘。', 400, 'HISTORY_PROMPT_MISSING');
    }

    const ensured = galleryStore.ensureRecordForHistoryItem(source);
    const recordEntity = ensured.record;
    let variant = ensured.variant;
    if (ensured.changed) {
      await galleryStore.persistRecords();
      await galleryStore.persistHistory();
    }

    const foundSourceFile = await galleryStore.findExistingOutputPath(source);
    if (!foundSourceFile) {
      throw new AppError('这条记录的原图文件已不存在。', 404, 'HISTORY_FILE_MISSING');
    }

    let prompt = source.prompt;
    if (typeof body.prompt === 'string') {
      prompt = body.prompt.trim().slice(0, MAX_RERENDER_PROMPT);
      if (!prompt && !hasCharacters) {
        throw new AppError('重画提示词不能为空。', 400, 'EMPTY_PROMPT');
      }
    }

    if (prompt !== source.prompt || Array.isArray(body.characters)) {
      variant = await galleryStore.appendRecordVariant(recordEntity, {
        title: `手动编辑 · ${variant.title || 'Tag 版本'}`,
        llmTags: prompt,
        characters: activeCharacters,
        structured: hasCharacters,
        source: 'manual',
        llmModel: source.llmModel,
      });
    }

    const seedMode = body.seedMode === 'same' ? 'same' : 'new';
    const negativePrompt =
      typeof body.negativePrompt === 'string'
        ? body.negativePrompt.slice(0, 8_000)
        : source.negativePrompt;
    const model =
      typeof body.model === 'string' && body.model.trim()
        ? body.model.trim().slice(0, 120)
        : source.model || cfg.novelai.model;
    const sampler = NAI_SAMPLERS.has(body.sampler) ? body.sampler : source.sampler;
    const noiseSchedule = NOISE_SCHEDULES.has(body.noiseSchedule)
      ? body.noiseSchedule
      : source.noiseSchedule;

    const numeric = (value, fallback) =>
      Number.isFinite(Number(value)) ? Number(value) : fallback;

    let targetAlbumId =
      source.albumId && galleryStore.findAlbum(source.albumId) ? source.albumId : null;
    if (Object.prototype.hasOwnProperty.call(body, 'albumId')) {
      targetAlbumId = galleryStore.resolveTargetAlbumId(body.albumId);
    }

    const novai = normalizeConfig({
      novelai: {
        ...cfg.novelai,
        model,
        sampler,
        noiseSchedule,
        steps: numeric(body.steps, source.steps),
        scale: numeric(body.scale, source.scale),
        cfgRescale: numeric(body.cfgRescale, source.cfgRescale),
        width: numeric(body.width, source.width),
        height: numeric(body.height, source.height),
        qualityToggle:
          typeof body.qualityToggle === 'boolean' ? body.qualityToggle : source.qualityToggle,
        ucPresetId:
          body.ucPresetId !== undefined
            ? body.ucPresetId
            : source.ucPresetId || cfg.novelai.ucPresetId,
        qualityPresetId:
          body.qualityPresetId !== undefined
            ? body.qualityPresetId
            : source.qualityPresetId || cfg.novelai.qualityPresetId,
        transparentBackground:
          typeof body.transparentBackground === 'boolean'
            ? body.transparentBackground
            : Boolean(source.transparentBackground),
        varietyBoost:
          typeof body.varietyBoost === 'boolean' ? body.varietyBoost : Boolean(source.varietyBoost),
        negativePrompt,
        seed: seedMode === 'same' ? source.seed : -1,
      },
    }).novelai;

    const capabilities = resolveCapabilities(novai.model);
    const plan = {
      capabilities,
      compiled: {
        positive: prompt,
        negative: negativePrompt || novai.negativePrompt,
        characters: activeCharacters.map((c, idx) => ({
          name: c.name || `角色 ${idx + 1}`,
          prompt: c.prompt,
          uc: c.uc || '',
          center: c.center || { x: 0.5, y: 0.5 },
          enabled: true,
        })),
        warnings: [],
      },
    };

    // 支持灯箱一键「原图转图生图升格（如 V4.5 -> V5 Full）」
    let img2imgSpec = isPlainObject(body.img2img) ? { ...body.img2img } : null;
    if (body.useSourceAsImg2Img && !img2imgSpec) {
      img2imgSpec = {
        enabled: true,
        sourceHistoryId: source.id,
        strength: numeric(body.img2imgStrength, 0.45),
        noise: numeric(body.img2imgNoise, 0),
      };
    } else if (img2imgSpec && img2imgSpec.enabled !== false && !img2imgSpec.imageBase64 && !img2imgSpec.sourceHistoryId) {
      img2imgSpec.sourceHistoryId = source.id;
    }
    const img2img = await hydrateImg2Img(img2imgSpec);
    const references = Array.isArray(body.references)
      ? await collectAndHydrateReferences([body.references], capabilities)
      : [];

    const render = await renderWithNovelAi(novai, plan, onStage, {
      albumId: targetAlbumId,
      references,
      img2img,
      signal,
    });

    const record = galleryStore.makeHistoryRecord({
      filename: render.filename,
      relativePath: render.relativePath,
      albumId: targetAlbumId,
      parentId: source.id,
      recordId: recordEntity.id,
      variantId: variant.id,
      userText: recordEntity.userText,
      prompt,
      llmTags: variant.llmTags,
      characters: plan.compiled.characters,
      negativePrompt: plan.compiled.negative,
      structured: hasCharacters || (prompt === source.prompt && Boolean(source.structured)),
      action: render.action,
      referenceCount: render.referenceCount,
      novai,
      seed: render.seed,
      llmProvider: source.llmProvider,
      llmModel: source.llmModel,
      startedAt,
    });

    await galleryStore.addHistoryRecord(record);
    recordEntity.updatedAt = new Date().toISOString();
    await galleryStore.persistRecords().catch(() => {});
    await galleryStore.attachMetadataForItem(record).catch(() => {});
    return record;
  }

  /* 任务 5：漫画分镜单格生图（自动锚定角色库 + 画风锁 + 参考图） --------- */

  async function renderComicPanel(
    comicId,
    panelId,
    options = {},
    onStage = () => {},
    { albumId = null, signal } = {},
  ) {
    const startedAt = Date.now();
    const cfg = clone(getConfig());
    const opts = isPlainObject(options) ? options : {};

    const comic = comicsStore.find(comicId);
    if (!comic) throw new AppError('没有找到该漫画工程。', 404, 'COMIC_NOT_FOUND');
    const panel = comic.panels.find((entry) => entry.id === panelId);
    if (!panel) throw new AppError('没有找到该分镜格。', 404, 'PANEL_NOT_FOUND');

    const novai = normalizeConfig({
      novelai: {
        ...cfg.novelai,
        ...(opts.model ? { model: opts.model } : {}),
        width: panel.width,
        height: panel.height,
        seed: Number.isInteger(Number(opts.seed)) && Number(opts.seed) >= 0 ? Number(opts.seed) : -1,
      },
    }).novelai;

    if (!novai.apiKey) {
      throw new AppError('还没有配置 NovelAI API Key，请先填写并保存。', 400, 'NAI_API_KEY_MISSING');
    }

    const targetAlbumId = galleryStore.resolveTargetAlbumId(albumId);
    const capabilities = resolveCapabilities(novai.model);
    const useReferences = opts.useReferences !== false;

    const charEnriched = enrichCharactersWithLibrary(panel.characters || [], {
      collectBoundReferences: useReferences,
    });

    const sceneTags = dedupeTags([
      ...promptTags(comic.styleTags),
      ...promptTags(comic.sceneAnchor),
      ...promptTags(panel.shot),
      ...promptTags(panel.scene),
      'no text',
    ]).join(', ');

    const extraNegative = dedupeTags([
      'speech bubble',
      'comic',
      '4koma',
      'multiple views',
      'text',
      ...promptTags(panel.negative),
    ]).join(', ');

    const plan = planRender(novai, {
      tags: sceneTags,
      characters: charEnriched.characters,
      negative: extraNegative,
    });

    const styleRefs =
      useReferences && comic.styleReferenceAssetId
        ? [
            {
              assetId: comic.styleReferenceAssetId,
              name: `${comic.title} · 画风参考`,
              mode: 'style',
              strength: 1,
              enabled: true,
              _autoBound: true,
            },
          ]
        : [];
    const autoCharRefs = charEnriched.boundReferences.map((r) => ({ ...r, _autoBound: true }));
    const references = await collectAndHydrateReferences([styleRefs, autoCharRefs], capabilities);
    const img2img = await hydrateImg2Img(opts.img2img);

    const render = await renderWithNovelAi(novai, plan, onStage, {
      albumId: targetAlbumId,
      references,
      img2img,
      signal,
    });

    const userSummary = `${comic.title} · 第 ${panel.index} 格：${panel.captionTitle}`;
    let record = galleryStore.findRecordByText(userSummary);
    let variant = record?.variants?.[record.variants.length - 1] || null;
    if (!record || !variant) {
      ({ record, variant } = await galleryStore.createRecordWithVariant(userSummary, {
        title: `${comic.title} #${panel.index}`,
        llmTags: sceneTags,
        characters: render.compiled.characters,
        negative: extraNegative,
        structured: render.compiled.characters.length > 0,
        source: 'llm',
        llmModel: cfg.llm.model,
      }));
    }

    const historyItem = galleryStore.makeHistoryRecord({
      filename: render.filename,
      relativePath: render.relativePath,
      albumId: targetAlbumId,
      recordId: record.id,
      variantId: variant.id,
      comicId: comic.id,
      panelId: panel.id,
      userText: userSummary,
      prompt: render.compiled.positive,
      llmTags: sceneTags,
      characters: render.compiled.characters,
      negativePrompt: render.compiled.negative,
      promptWarnings: render.compiled.warnings,
      structured: render.compiled.characters.length > 0,
      action: render.action,
      referenceCount: render.referenceCount,
      novai,
      seed: render.seed,
      llmProvider: 'openai',
      llmModel: cfg.llm.model,
      startedAt,
    });

    await galleryStore.addHistoryRecord(historyItem);
    await comicsStore.attachPanelImage(comic.id, panel.id, historyItem.id);
    await galleryStore.attachMetadataForItem(historyItem).catch(() => {});
    return historyItem;
  }

  /** 统一队列任务分发执行器。 */
  async function executeJobSpec(job, onStage, signal) {
    if (job.kind === 'rerender') {
      return rerenderFromHistory(job.historyId, job.options, onStage, { signal });
    }
    if (job.kind === 'reroll') {
      return rerollRecordVariant(job.recordId, onStage, { signal });
    }
    if (job.kind === 'render') {
      return renderRecordVariant(job.recordId, job.variantId, onStage, {
        albumId: job.albumId,
        signal,
      });
    }
    if (job.kind === 'comic-panel') {
      return renderComicPanel(job.comicId, job.panelId, job.options, onStage, {
        albumId: job.albumId,
        signal,
      });
    }
    return runGeneration(job.text, onStage, {
      albumId: job.albumId,
      options: job.options,
      signal,
    });
  }

  /* 漫画 AI 拆格编排 ----------------------------------------------------- */

  async function planComicPanels(
    {
      synopsis,
      format,
      panelCount,
      sceneAnchor,
      styleTags = '',
      styleReferenceAssetId = '',
      castCharacterIds,
    },
    signal,
  ) {
    const cfg = clone(getConfig());
    if (!cfg.llm.apiKey) {
      throw new AppError('请先填写 LLM API Key 再使用 AI 分镜编剧。', 400, 'LLM_API_KEY_MISSING');
    }
    const text = asString(synopsis, '').trim();
    if (!text) {
      throw new AppError('请先输入一段剧情、对话或灵感描述。', 400, 'COMIC_SYNOPSIS_EMPTY');
    }

    const capabilities = resolveCapabilities(cfg.novelai.model);
    const castCharacters = (Array.isArray(castCharacterIds) ? castCharacterIds : [])
      .map((id) => assetsStore.findCharacter(id))
      .filter(Boolean);

    const planned = await generateComicPlanWithOpenAi(
      cfg.llm,
      {
        synopsis: text,
        format,
        panelCount: Number(panelCount) || 0,
        sceneAnchor: asString(sceneAnchor, ''),
        styleTags: asString(styleTags, ''),
        hasStyleReference: Boolean(asString(styleReferenceAssetId, '').trim()),
        capabilities,
        castCharacters,
      },
      signal,
    );

    // 自动为匹配到登场角色库的每格角色关联 characterId（含别名与单角色代词兜底对齐）
    for (const panel of planned.panels) {
      const pChars = panel.characters || [];
      panel.characters = pChars.map((char) => {
        const lowerName = String(char.name || '').trim().toLowerCase();
        let matched = castCharacters.find(
          (lib) =>
            lib.name.toLowerCase() === lowerName ||
            lib.aliases.some((a) => a.toLowerCase() === lowerName),
        );
        if (!matched && castCharacters.length === 1 && pChars.length === 1) {
          const otherLib = lowerName ? assetsStore.findCharacter(char.name) : null;
          if (!otherLib || otherLib.id === castCharacters[0].id) {
            matched = castCharacters[0];
          }
        }
        return matched ? { ...char, characterId: matched.id, name: matched.name } : char;
      });
    }

    return planned;
  }

  return {
    fetchLlmModels,
    planRender,
    renderWithNovelAi,
    runGeneration,
    rerollRecordVariant,
    renderRecordVariant,
    rerenderFromHistory,
    renderComicPanel,
    planComicPanels,
    executeJobSpec,
  };
}

/** 兼容旧版提示词拼接纯函数导出。 */
function buildFinalPrompt(novai, llmTags) {
  const merged = [
    ...promptTags(novai.artistPrompt),
    ...promptTags(llmTags),
    ...promptTags(novai.basePositive),
  ];
  const seen = new Set();
  const unique = [];
  for (const tag of merged) {
    const key = tagDedupeKey(tag);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push(tag);
  }
  return unique.join(', ');
}

module.exports = {
  publicErrorInfo,
  fetchLlmModels,
  parseLlmOutput,
  mergeSystemMessages,
  buildChatMessages,
  buildFinalPrompt,
  extractImageFromNaiResponse,
  createEngine,
};
