'use strict';

const zlib = require('node:zlib');
const { normalizeUcPreset, normalizeQualityPreset } = require('./nai/capabilities');

/**
 * PNG 文本元数据编解码模块（v3.0）。
 *
 * 功能：
 * 1. 向生成的 PNG 内嵌 A1111 `parameters` 与完整 `NAI-Atelier` JSON（自动按字符集选 tEXt / iTXt）；
 * 2. 解析任意外部拖入的 PNG（支持 NovelAI 官方 `Comment`/`Description`/`Source`、A1111 `parameters`、
 *    以及本应用 `NAI-Atelier` 块），实现「拖图进工作台一键抄参数」。
 */

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const IMAGE_EXTENSION_RE = /\.(png|jpe?g|webp)$/i;
const OWN_METADATA_KEYWORDS = new Set(['parameters', 'NAI-Atelier']);

let crcTable = null;

function crc32(buffer) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let value = n;
      for (let bit = 0; bit < 8; bit += 1) {
        value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
      }
      crcTable[n] = value >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildPngChunk(type, data) {
  const typeBuffer = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuffer, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

function buildPngTextChunk(keyword, text) {
  const value = String(text ?? '');
  const latin1Safe = /^[\u0000-\u00ff]*$/.test(value);
  if (latin1Safe) {
    const data = Buffer.concat([
      Buffer.from(keyword, 'latin1'),
      Buffer.from([0]),
      Buffer.from(value, 'latin1'),
    ]);
    return buildPngChunk('tEXt', data);
  }
  const data = Buffer.concat([
    Buffer.from(keyword, 'latin1'),
    Buffer.from([0, 0, 0, 0, 0]),
    Buffer.from(value, 'utf8'),
  ]);
  return buildPngChunk('iTXt', data);
}

function buildMetadataParametersText(metadata) {
  const prompt = typeof metadata.prompt === 'string' ? metadata.prompt : '';
  const lines = [prompt];
  if (metadata.negativePrompt) lines.push(`Negative prompt: ${metadata.negativePrompt}`);
  lines.push(
    [
      `Steps: ${metadata.steps}`,
      `Sampler: ${metadata.sampler}`,
      `Schedule type: ${metadata.noiseSchedule}`,
      `CFG scale: ${metadata.scale}`,
      `Seed: ${metadata.seed}`,
      `Size: ${metadata.width}x${metadata.height}`,
      `Model: ${metadata.model}`,
      `NAI Atelier: ${metadata.appVersion}`,
    ].join(', '),
  );
  return lines.join('\n');
}

function embedPngMetadata(buffer, metadata) {
  if (
    !Buffer.isBuffer(buffer) ||
    buffer.length < PNG_SIGNATURE.length + 12 ||
    !buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
  ) {
    return buffer;
  }

  const newChunks = [
    buildPngTextChunk('parameters', buildMetadataParametersText(metadata)),
    buildPngTextChunk('NAI-Atelier', JSON.stringify(metadata)),
  ];
  const output = [PNG_SIGNATURE];
  let offset = PNG_SIGNATURE.length;
  let inserted = false;

  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const chunkEnd = offset + 12 + length;
    if (chunkEnd > buffer.length) return buffer;
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    let keep = true;

    if (type === 'tEXt' || type === 'iTXt' || type === 'zTXt') {
      const dataStart = offset + 8;
      const data = buffer.subarray(dataStart, dataStart + length);
      const nullIndex = data.indexOf(0);
      const keyword = nullIndex >= 0 ? data.subarray(0, nullIndex).toString('latin1') : '';
      if (OWN_METADATA_KEYWORDS.has(keyword)) keep = false;
    }

    if (type === 'IEND') {
      for (const chunk of newChunks) output.push(chunk);
      inserted = true;
    }
    if (keep) output.push(buffer.subarray(offset, chunkEnd));
    offset = chunkEnd;
    if (type === 'IEND') break;
  }

  return inserted ? Buffer.concat(output) : buffer;
}

/** 读取 PNG 内的全部 tEXt / iTXt / zTXt 键值对。 */
function extractPngTextChunks(buffer) {
  const chunks = {};
  if (
    !Buffer.isBuffer(buffer) ||
    buffer.length < PNG_SIGNATURE.length + 12 ||
    !buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
  ) {
    return chunks;
  }

  let offset = PNG_SIGNATURE.length;
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const chunkEnd = offset + 12 + length;
    if (chunkEnd > buffer.length) break;
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);

    if (type === 'tEXt') {
      const nul = data.indexOf(0);
      if (nul > 0) {
        const key = data.subarray(0, nul).toString('latin1');
        chunks[key] = data.subarray(nul + 1).toString('latin1');
      }
    } else if (type === 'zTXt') {
      const nul = data.indexOf(0);
      if (nul > 0 && nul + 2 <= data.length && data[nul + 1] === 0) {
        const key = data.subarray(0, nul).toString('latin1');
        try {
          chunks[key] = zlib.inflateSync(data.subarray(nul + 2)).toString('latin1');
        } catch {
          // 忽略损坏的压缩块
        }
      }
    } else if (type === 'iTXt') {
      const nul = data.indexOf(0);
      if (nul > 0 && nul + 3 <= data.length) {
        const key = data.subarray(0, nul).toString('latin1');
        const compressed = data[nul + 1] === 1;
        let cursor = nul + 3;
        const langEnd = data.indexOf(0, cursor);
        if (langEnd >= 0) {
          cursor = langEnd + 1;
          const transEnd = data.indexOf(0, cursor);
          if (transEnd >= 0) {
            const payload = data.subarray(transEnd + 1);
            try {
              chunks[key] = compressed
                ? zlib.inflateSync(payload).toString('utf8')
                : payload.toString('utf8');
            } catch {
              // 忽略异常块
            }
          }
        }
      }
    }

    offset = chunkEnd;
    if (type === 'IEND') break;
  }
  return chunks;
}

/** 解析外部或本机 PNG 的生成参数（支持 NAI-Atelier / NovelAI 官方 Comment / A1111 parameters）。 */
function inspectPngGenerationInfo(buffer) {
  const chunks = extractPngTextChunks(buffer);
  if (chunks['NAI-Atelier']) {
    try {
      const meta = JSON.parse(chunks['NAI-Atelier']);
      return {
        source: 'nai-atelier',
        prompt: meta.prompt || '',
        negativePrompt: meta.negativePrompt || '',
        characters: Array.isArray(meta.characters) ? meta.characters : [],
        model: meta.model || '',
        sampler: meta.sampler || '',
        noiseSchedule: meta.noiseSchedule || '',
        steps: meta.steps,
        scale: meta.scale,
        cfgRescale: meta.cfgRescale,
        width: meta.width,
        height: meta.height,
        seed: meta.seed,
        ucPresetId: meta.ucPresetId || '',
        qualityPresetId: meta.qualityPresetId || '',
        transparentBackground: Boolean(meta.transparentBackground),
        varietyBoost: Boolean(meta.varietyBoost),
        userText: meta.userText || '',
      };
    } catch {
      // 继续尝试其他格式
    }
  }

  if (chunks.Comment) {
    try {
      const comment = JSON.parse(chunks.Comment);
      const v4p = comment.v4_prompt?.caption || {};
      const v4n = comment.v4_negative_prompt?.caption || {};
      const charCaptions = Array.isArray(v4p.char_captions) ? v4p.char_captions : [];
      const negCaptions = Array.isArray(v4n.char_captions) ? v4n.char_captions : [];
      const characters = charCaptions
        .map((entry, idx) => ({
          name: `角色 ${idx + 1}`,
          prompt: String(entry?.char_caption || '').trim(),
          uc: String(negCaptions[idx]?.char_caption || '').trim(),
          center: entry?.centers?.[0] || null,
        }))
        .filter((entry) => entry.prompt);
      const sourceText = String(chunks.Source || '');
      let model = '';
      if (/V5/i.test(sourceText)) model = 'nai-diffusion-5-full';
      else if (/V4\.5/i.test(sourceText)) model = 'nai-diffusion-4-5-full';
      else if (/V4/i.test(sourceText)) model = 'nai-diffusion-4-full';
      else if (/V3/i.test(sourceText)) model = 'nai-diffusion-3';

      return {
        source: 'novelai',
        prompt: v4p.base_caption ?? comment.prompt ?? chunks.Description ?? '',
        negativePrompt: v4n.base_caption ?? comment.uc ?? '',
        characters,
        model,
        sampler: comment.sampler || '',
        noiseSchedule: comment.noise_schedule || '',
        steps: comment.steps,
        scale: comment.scale,
        cfgRescale: comment.cfg_rescale,
        width: comment.width,
        height: comment.height,
        seed: comment.seed,
      };
    } catch {
      // 继续尝试 A1111
    }
  }

  if (chunks.parameters) {
    const lines = String(chunks.parameters).split(/\r?\n/);
    const metaLine = lines.at(-1) || '';
    const negIndex = lines.findIndex((line) => /^Negative prompt:/i.test(line));
    const promptEnd = negIndex >= 0 ? negIndex : Math.max(0, lines.length - 1);
    const prompt = lines.slice(0, promptEnd).join('\n').trim();
    const negativePrompt =
      negIndex >= 0
        ? lines
            .slice(negIndex, Math.max(negIndex + 1, lines.length - 1))
            .join('\n')
            .replace(/^Negative prompt:\s*/i, '')
            .trim()
        : '';
    const grab = (key) => {
      const m = metaLine.match(new RegExp(`${key}:\\s*([^,]+)`, 'i'));
      return m ? m[1].trim() : '';
    };
    const size = grab('Size').split('x');
    return {
      source: 'a1111',
      prompt,
      negativePrompt,
      characters: [],
      model: grab('Model'),
      sampler: grab('Sampler'),
      noiseSchedule: grab('Schedule type'),
      steps: Number(grab('Steps')) || undefined,
      scale: Number(grab('CFG scale')) || undefined,
      seed: Number(grab('Seed')) || undefined,
      width: Number(size[0]) || undefined,
      height: Number(size[1]) || undefined,
    };
  }

  return null;
}

function sidecarNameForFilename(filename) {
  return String(filename ?? '').replace(IMAGE_EXTENSION_RE, '.json');
}

function sidecarPathForImage(absoluteImagePath) {
  return String(absoluteImagePath ?? '').replace(IMAGE_EXTENSION_RE, '.json');
}

function buildMetadataSnapshot(item, appVersion) {
  return {
    schema: 'nai-atelier.metadata/1',
    app: 'NAI Atelier',
    appVersion,
    exportedAt: new Date().toISOString(),
    id: item.id,
    filename: item.filename,
    relativePath: item.relativePath,
    url: item.url,
    albumId: item.albumId,
    parentId: item.parentId,
    recordId: item.recordId || '',
    variantId: item.variantId || '',
    comicId: item.comicId || '',
    panelId: item.panelId || '',
    userText: item.userText || '',
    prompt: item.prompt,
    llmTags: item.llmTags,
    characters: Array.isArray(item.characters) ? JSON.parse(JSON.stringify(item.characters)) : [],
    structured: Boolean(item.structured),
    action: item.action || 'generate',
    referenceCount: Number(item.referenceCount) || 0,
    negativePrompt: item.negativePrompt,
    model: item.model,
    sampler: item.sampler,
    noiseSchedule: item.noiseSchedule,
    steps: item.steps,
    scale: item.scale,
    cfgRescale: item.cfgRescale,
    width: item.width,
    height: item.height,
    seed: item.seed,
    qualityToggle: item.qualityToggle,
    ucPresetId: normalizeUcPreset(item.ucPresetId),
    qualityPresetId: normalizeQualityPreset(item.qualityPresetId),
    transparentBackground: Boolean(item.transparentBackground),
    varietyBoost: Boolean(item.varietyBoost),
    llmProvider: item.llmProvider,
    llmModel: item.llmModel,
    createdAt: item.createdAt,
    elapsedMs: item.elapsedMs,
  };
}

module.exports = {
  PNG_SIGNATURE,
  IMAGE_EXTENSION_RE,
  OWN_METADATA_KEYWORDS,
  crc32,
  buildPngChunk,
  buildPngTextChunk,
  buildMetadataParametersText,
  embedPngMetadata,
  extractPngTextChunks,
  inspectPngGenerationInfo,
  sidecarNameForFilename,
  sidecarPathForImage,
  buildMetadataSnapshot,
};
