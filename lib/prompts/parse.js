'use strict';

const { normalizeCenter } = require('../nai/compile');

/**
 * 结构化 LLM 输出解析（v3.0）。
 *
 * 支持两种结构化契约：
 * 1. 单图场景 + 多角色 JSON：`parseStructuredOutput()`
 * 2. 多格分镜 / 漫画脚本 JSON：`parseComicPlanOutput()`
 */

const MAX_CHARACTERS_HARD_LIMIT = 10;
const MAX_COMIC_PANELS_LIMIT = 16;

function stripCodeFence(text) {
  const value = String(text || '').trim();
  const fenced = value.match(/```(?:json|JSON)?\s*([\s\S]*?)```/);
  if (fenced) return fenced[1].trim();
  return value;
}

/**
 * 轻量确定性 JSON 自愈：修复真实 LLM 最常见的两类语法瑕疵（无需额外发起重试请求）：
 * 1. 字符串字面量内未转义的裸换行 / 制表符；
 * 2. 对象或数组末尾多余的尾随逗号（`,}` / `,]`）。
 */
function repairJsonCandidate(candidate) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < candidate.length; i += 1) {
    const ch = candidate[i];
    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
      } else if (ch === '\\') {
        out += ch;
        escaped = true;
      } else if (ch === '"') {
        out += ch;
        inString = false;
      } else if (ch === '\n') {
        out += '\\n';
      } else if (ch === '\r') {
        // drop CR
      } else if (ch === '\t') {
        out += '\\t';
      } else {
        out += ch;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

function tryParseJsonObject(candidate) {
  try {
    return JSON.parse(candidate);
  } catch {
    try {
      return JSON.parse(repairJsonCandidate(candidate));
    } catch {
      return null;
    }
  }
}

function extractJsonObject(text) {
  const value = stripCodeFence(text);
  const start = value.indexOf('{');
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = start; index < value.length; index += 1) {
    const char = value[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        const candidate = value.slice(start, index + 1);
        return tryParseJsonObject(candidate);
      }
    }
  }

  // 若末尾被 max_tokens 轻微截断缺失右括号，尝试按未闭合深度补齐一次
  if (depth > 0 && depth <= 4 && !inString) {
    const balanced = value.slice(start) + '}'.repeat(depth);
    return tryParseJsonObject(balanced);
  }
  return null;
}

function asText(value, limit) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, limit);
}

function normalizeCharacters(raw, maxCharacters) {
  const list = Array.isArray(raw) ? raw : [];
  const limit = Number.isFinite(maxCharacters)
    ? Math.max(0, Math.min(MAX_CHARACTERS_HARD_LIMIT, maxCharacters))
    : MAX_CHARACTERS_HARD_LIMIT;

  return list
    .filter((item) => item && typeof item === 'object')
    .map((item, index) => ({
      name: asText(item.name, 60) || `角色 ${index + 1}`,
      prompt: asText(item.prompt, 4000),
      uc: asText(item.uc, 2000),
      center: item.center ? normalizeCenter(item.center) : null,
    }))
    .filter((item) => item.prompt)
    .slice(0, limit);
}

function normalizeStructuredPayload(raw, { maxCharacters = MAX_CHARACTERS_HARD_LIMIT } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

  const scene = asText(raw.scene ?? raw.tags ?? raw.prompt, 8000);
  const characters = normalizeCharacters(raw.characters, maxCharacters);
  if (!scene && !characters.length) return null;

  return {
    structured: true,
    title: asText(raw.title, 60),
    scene,
    characters,
    negative: asText(raw.negative ?? raw.uc, 4000),
  };
}

function parseStructuredOutput(text, options = {}) {
  const object = extractJsonObject(text);
  if (!object) return null;
  return normalizeStructuredPayload(object, options);
}

/** 解析 LLM 产出的多格分镜 / 漫画脚本 JSON。 */
function parseComicPlanOutput(text, { maxPanels = MAX_COMIC_PANELS_LIMIT, maxCharacters = 6 } = {}) {
  const raw = extractJsonObject(text);
  if (!raw || typeof raw !== 'object') return null;
  const rawPanels = Array.isArray(raw.panels)
    ? raw.panels
    : Array.isArray(raw.images)
      ? raw.images
      : null;
  if (!rawPanels || rawPanels.length === 0) return null;

  const validAspects = new Set(['portrait', 'landscape', 'square', 'wide', 'tall']);
  const validDialogueKinds = new Set(['speech', 'thought', 'narration', 'shout']);

  const panels = rawPanels
    .filter((item) => item && typeof item === 'object')
    .slice(0, Math.max(1, Math.min(MAX_COMIC_PANELS_LIMIT, maxPanels)))
    .map((panel, index) => {
      const characters = normalizeCharacters(panel.characters, maxCharacters);
      const rawAspect = asText(panel.aspect ?? panel.orientation, 20).toLowerCase();
      const aspect = validAspects.has(rawAspect) ? rawAspect : 'portrait';
      const dialogues = (Array.isArray(panel.dialogues) ? panel.dialogues : [])
        .filter((dlg) => dlg && typeof dlg === 'object' && asText(dlg.text, 400))
        .slice(0, 8)
        .map((dlg, dIdx) => {
          const speaker = asText(dlg.speaker, 40);
          const matchedChar = speaker
            ? characters.find((c) => c.name.toLowerCase() === speaker.toLowerCase())
            : null;
          const anchorX = matchedChar?.center ? matchedChar.center.x : 0.25 + (dIdx % 2) * 0.5;
          const kind = validDialogueKinds.has(dlg.kind) ? dlg.kind : speaker ? 'speech' : 'narration';
          return {
            speaker,
            text: asText(dlg.text, 400),
            kind,
            x: Math.min(0.88, Math.max(0.12, anchorX)),
            y: Math.min(0.85, 0.16 + dIdx * 0.16),
            tailX: anchorX,
            tailY: Math.min(0.9, 0.36 + dIdx * 0.14),
          };
        });

      return {
        captionTitle: asText(panel.captionTitle ?? panel.title, 80) || `第 ${index + 1} 格`,
        shot: asText(panel.shot, 60),
        aspect,
        scene: asText(panel.scene ?? panel.tags ?? panel.prompt, 6000),
        negative: asText(panel.negative ?? panel.uc, 3000),
        characters,
        dialogues,
      };
    })
    .filter((panel) => panel.scene || panel.characters.length > 0);

  if (panels.length === 0) return null;

  return {
    title: asText(raw.title, 80),
    sceneAnchor: asText(raw.sceneAnchor, 2000),
    panels,
  };
}

module.exports = {
  stripCodeFence,
  extractJsonObject,
  normalizeStructuredPayload,
  parseStructuredOutput,
  parseComicPlanOutput,
  MAX_CHARACTERS_HARD_LIMIT,
  MAX_COMIC_PANELS_LIMIT,
};
