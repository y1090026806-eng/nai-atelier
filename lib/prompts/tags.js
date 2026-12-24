'use strict';

/**
 * Tag 级工具：拆分 / 去重 / 权重归一化。
 *
 * 这里是全仓库唯一的 tag 去重口径，server.js 的提示词拼接、结构化输出的
 * 多角色合并、以及前端预览都走同一套规则，避免出现「同一个 tag 拼了两次」
 * 或者「(1girl:1.2) 和 1girl 被当成两个」的问题。
 */

const WEIGHT_RE = /^(.*?):\s*([0-9]*\.?[0-9]+)\s*$/;
const NAI_COLON_WEIGHT_OPEN_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)::/;
const NAI_COLON_WEIGHT_FULL_RE = /^([+-]?(?:\d+\.?\d*|\.\d+))::([\s\S]*)::$/;

/**
 * 作用域感知的 Tag 切分器：
 * - 普通逗号与换行正常切分；
 * - 保护 NovelAI V4.5/V5 多词权重块 `1.5::tag1, tag2::` 以及括号块 `{a, b}` / `(a, b:1.2)` / `[a, b]`
 *   内部逗号不被劈断；换行符始终强制断开以防未闭合语法吞噬后续行。
 */
function promptTags(value) {
  const source = String(value ?? '');
  if (!source.trim()) return [];

  const result = [];
  let buffer = '';
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let inDoubleColon = false;

  const flush = () => {
    const trimmed = buffer.trim();
    if (trimmed) result.push(trimmed);
    buffer = '';
  };

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];

    if (ch === '\r') continue;
    if (ch === '\n') {
      flush();
      parenDepth = 0;
      bracketDepth = 0;
      braceDepth = 0;
      inDoubleColon = false;
      continue;
    }

    // 仅在当前 token 起始处识别 `n::...::`（且本行后续确实存在闭合 `::`）
    if (!inDoubleColon && !buffer.trim()) {
      const restOfLine = source.slice(i).split(/\r?\n/, 1)[0];
      const openMatch = NAI_COLON_WEIGHT_OPEN_RE.exec(restOfLine);
      if (openMatch) {
        const afterOpen = restOfLine.slice(openMatch[0].length);
        if (afterOpen.includes('::')) {
          inDoubleColon = true;
          buffer += openMatch[0];
          i += openMatch[0].length - 1;
          continue;
        }
      }
    }

    if (inDoubleColon && ch === ':' && source[i + 1] === ':') {
      buffer += '::';
      i += 1;
      inDoubleColon = false;
      continue;
    }

    if (!inDoubleColon) {
      if (ch === '(' && source.slice(i + 1).split(/\r?\n/, 1)[0].includes(')')) {
        parenDepth += 1;
      } else if (ch === ')' && parenDepth > 0) {
        parenDepth -= 1;
      } else if (ch === '[' && source.slice(i + 1).split(/\r?\n/, 1)[0].includes(']')) {
        bracketDepth += 1;
      } else if (ch === ']' && bracketDepth > 0) {
        bracketDepth -= 1;
      } else if (ch === '{' && source.slice(i + 1).split(/\r?\n/, 1)[0].includes('}')) {
        braceDepth += 1;
      } else if (ch === '}' && braceDepth > 0) {
        braceDepth -= 1;
      }
    }

    if (
      ch === ',' &&
      !inDoubleColon &&
      parenDepth === 0 &&
      bracketDepth === 0 &&
      braceDepth === 0
    ) {
      flush();
      continue;
    }

    buffer += ch;
  }

  flush();
  return result;
}

/**
 * 把 tag 归一成比较用的 key：忽略 NovelAI 权重语法（`1.3::tag::` / `{tag}` / `[tag]`）与 A1111 括号，
 * 所以 `1.2::1girl::`、`{1girl}`、`(1girl:1.2)`、`((1girl))`、`1girl` 视为同一个正向 tag；
 * 负权重（如 `-1::glasses::`）保留 `neg:` 前缀，避免被前置正向特征静默吞掉。
 */
function tagDedupeKey(tag) {
  let value = String(tag ?? '').trim();
  let negativeWeight = false;

  for (let round = 0; round < 8; round += 1) {
    const naiWeighted = value.match(NAI_COLON_WEIGHT_FULL_RE);
    if (naiWeighted && !naiWeighted[2].includes('::')) {
      if (Number(naiWeighted[1]) < 0) negativeWeight = true;
      value = naiWeighted[2].trim();
      continue;
    }
    const weighted = value.match(/^\((.*):\s*([+-]?[0-9]*\.?[0-9]+)\s*\)$/);
    if (weighted) {
      if (Number(weighted[2]) < 0) negativeWeight = true;
      value = weighted[1].trim();
      continue;
    }
    if (
      (/^\(.*\)$/.test(value) && !value.slice(1, -1).includes(')(')) ||
      (/^\[.*\]$/.test(value) && !value.slice(1, -1).includes('][')) ||
      (/^\{.*\}$/.test(value) && !value.slice(1, -1).includes('}{'))
    ) {
      value = value.slice(1, -1).trim();
      continue;
    }
    break;
  }

  const normalized = value.toLowerCase().replace(/\s+/g, ' ');
  if (!normalized) return '';
  return negativeWeight ? `neg:${normalized}` : normalized;
}

/** 保留先出现的写法（先出现的通常是用户手写的、优先级更高的）。 */
function dedupeTags(tags) {
  const seen = new Set();
  const unique = [];
  for (const raw of tags) {
    const tag = String(raw ?? '').trim();
    if (!tag) continue;
    const key = tagDedupeKey(tag);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push(tag);
  }
  return unique;
}

/** 拆分 + 去重 + 逗号拼接。 */
function joinTags(tags) {
  return dedupeTags(tags).join(', ');
}

/**
 * 解析 `1.3::tag::` / `(tag:1.2)` / `tag::1.2` 形式的权重，返回 { tag, weight }。
 * 不改变原字符串，只用于 UI 展示和「按重要性裁剪」。
 */
function splitWeight(tag) {
  const value = String(tag ?? '').trim();
  const naiColon = value.match(NAI_COLON_WEIGHT_FULL_RE);
  if (naiColon && !naiColon[2].includes('::')) {
    return { tag: naiColon[2].trim(), weight: Number(naiColon[1]), weighted: true };
  }
  const nested = value.match(/^\((.*):\s*([+-]?[0-9]*\.?[0-9]+)\s*\)$/);
  if (nested) return { tag: nested[1].trim(), weight: Number(nested[2]), weighted: true };
  const colons = value.match(WEIGHT_RE);
  if (colons && colons[1].includes('::')) {
    const parts = colons[1].split('::');
    return { tag: parts[0].trim(), weight: Number(colons[2]), weighted: true };
  }
  return { tag: value, weight: 1, weighted: false };
}

/** 把长 tag 串裁剪到不超过 maxTags 个元素，保留原顺序。 */
function limitTags(tags, maxTags) {
  const list = Array.isArray(tags) ? tags : promptTags(tags);
  if (!Number.isFinite(maxTags) || maxTags <= 0 || list.length <= maxTags) return list.slice();
  return list.slice(0, maxTags);
}

/** 统计 tag 串里的元素数量（按逗号计）。 */
function countTags(value) {
  return promptTags(value).length;
}

module.exports = {
  promptTags,
  tagDedupeKey,
  dedupeTags,
  joinTags,
  splitWeight,
  limitTags,
  countTags,
};
