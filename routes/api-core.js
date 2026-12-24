'use strict';

const express = require('express');
const {
  listModelCapabilities,
  UC_PRESETS,
  QUALITY_PRESETS,
  DIRECTOR_SIZES,
  DIRECTOR_BUCKETS,
} = require('../lib/nai/capabilities');
const {
  MAX_PROMPT_PRESETS,
  normalizePromptPreset,
  normalizeUserPresets,
  listPromptPresets,
  exportPromptPresets,
  parseImportText,
  mergeImportedPresets,
} = require('../lib/prompts/presets');
const { listCreativeSkills, normalizeSkillIds } = require('../lib/prompts/skills');
const { inspectPngGenerationInfo } = require('../lib/png-metadata');
const { stripDataUrlPrefix } = require('../lib/nai/reference');
const { MAX_INPUT_CHARS } = require('../lib/store/gallery-store');
const { AppError, clone, isPlainObject, asString } = require('../lib/store/fs-utils');

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

/** 大载荷路由（PNG 元数据解析等）：由 server.js 按需配置 32MB JSON 限额。 */
function createRichCoreRouter() {
  const router = express.Router();

  router.post(
    '/png/inspect',
    asyncRoute(async (req, res) => {
      const clean = stripDataUrlPrefix(req.body?.imageBase64);
      if (!clean) throw new AppError('请提供 PNG 图片数据。', 400, 'PNG_EMPTY');
      const buffer = Buffer.from(clean, 'base64');
      const info = inspectPngGenerationInfo(buffer);
      if (!info) {
        throw new AppError('未在该图片中识别到 NovelAI / A1111 / NAI Atelier 生成参数。', 404, 'PNG_META_NOT_FOUND');
      }
      res.json({ info });
    }),
  );

  return router;
}

function createCoreRouter({
  appVersion,
  isStorageReady,
  getConfig,
  saveConfig,
  galleryStore,
  jobQueue,
  engine,
  publicErrorInfo,
}) {
  const router = express.Router();

  router.get('/health', (req, res) => {
    res.json({ ok: true, version: appVersion, storageReady: isStorageReady() });
  });

  router.get('/config', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ config: clone(getConfig()) });
  });

  router.post(
    '/config',
    asyncRoute(async (req, res) => {
      const config = await saveConfig(req.body);
      res.json({ config, savedAt: new Date().toISOString() });
    }),
  );

  router.post(
    '/llm/models',
    asyncRoute(async (req, res) => {
      const body = isPlainObject(req.body) ? req.body : {};
      const current = getConfig();
      const baseUrl = asString(body.baseUrl, current.llm.baseUrl).trim();
      const apiKey = asString(body.apiKey, current.llm.apiKey).trim();
      const models = await engine.fetchLlmModels({ baseUrl, apiKey });
      res.setHeader('Cache-Control', 'no-store');
      res.json({ models, fetchedAt: new Date().toISOString() });
    }),
  );

  /* 模型能力与请求诊断 --------------------------------------------------- */

  router.get('/nai/capabilities', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      models: listModelCapabilities(),
      ucPresets: UC_PRESETS,
      qualityPresets: QUALITY_PRESETS,
      directorSizes: DIRECTOR_SIZES,
      directorBuckets: DIRECTOR_BUCKETS,
    });
  });

  router.get('/nai/diagnostics', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(galleryStore.listDiagnostics());
  });

  router.delete(
    '/nai/diagnostics',
    asyncRoute(async (req, res) => {
      await galleryStore.clearDiagnostics();
      res.json({ ok: true, items: [] });
    }),
  );

  /* 提示词预设 CRUD & 导入导出 ------------------------------------------- */

  function promptPresetState() {
    const cfg = getConfig();
    return {
      presets: listPromptPresets(cfg.llm.promptPresets),
      activeId: cfg.llm.activePromptPresetId || '',
      structuredOutput: cfg.llm.structuredOutput,
      skills: listCreativeSkills(),
      activeSkills: cfg.llm.activeSkills || [],
      maxPresets: MAX_PROMPT_PRESETS,
    };
  }

  function findPromptPreset(id) {
    const key = asString(id, '').trim();
    if (!key) return null;
    return promptPresetState().presets.find((preset) => preset.id === key) || null;
  }

  router.get('/prompt-presets', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(promptPresetState());
  });

  router.post(
    '/prompt-presets/save',
    asyncRoute(async (req, res) => {
      const incoming = isPlainObject(req.body?.preset) ? req.body.preset : null;
      if (!incoming) throw new AppError('缺少预设内容。', 400, 'PRESET_REQUIRED');

      const cfg = getConfig();
      const userPresets = normalizeUserPresets(cfg.llm.promptPresets);
      const incomingId = incoming.builtin ? '' : asString(incoming.id, '').trim();
      const existingIndex = incomingId
        ? userPresets.findIndex((preset) => preset.id === incomingId)
        : -1;

      if (existingIndex < 0 && userPresets.length >= MAX_PROMPT_PRESETS) {
        throw new AppError(
          `提示词预设最多 ${MAX_PROMPT_PRESETS} 个，请先删除不用的。`,
          409,
          'PRESET_LIMIT',
        );
      }

      const preset = normalizePromptPreset({
        ...incoming,
        id: existingIndex >= 0 ? userPresets[existingIndex].id : '',
      });
      if (!preset) {
        throw new AppError('预设名称和至少一个提示词块都不能为空。', 400, 'PRESET_INVALID');
      }

      if (existingIndex >= 0) userPresets[existingIndex] = preset;
      else userPresets.push(preset);

      await saveConfig({ llm: { promptPresets: userPresets } });
      res.json({ preset, ...promptPresetState() });
    }),
  );

  router.post(
    '/prompt-presets/delete',
    asyncRoute(async (req, res) => {
      const id = asString(req.body?.id, '').trim();
      if (!id) throw new AppError('缺少预设 id。', 400, 'PRESET_ID_REQUIRED');
      if (id.startsWith('builtin-')) {
        throw new AppError('内置预设不能删除，可以「另存为」一份再改。', 400, 'PRESET_BUILTIN');
      }

      const cfg = getConfig();
      const userPresets = normalizeUserPresets(cfg.llm.promptPresets);
      const next = userPresets.filter((preset) => preset.id !== id);
      if (next.length === userPresets.length) {
        throw new AppError('没有找到这个预设，可能已被删除。', 404, 'PRESET_NOT_FOUND');
      }

      const llm = { promptPresets: next };
      if (cfg.llm.activePromptPresetId === id) llm.activePromptPresetId = '';
      await saveConfig({ llm });
      res.json(promptPresetState());
    }),
  );

  router.post(
    '/prompt-presets/apply',
    asyncRoute(async (req, res) => {
      const preset = findPromptPreset(req.body?.id);
      if (!preset) throw new AppError('没有找到这个预设，可能已被删除。', 404, 'PRESET_NOT_FOUND');

      const config = await saveConfig({
        llm: {
          promptBlocks: preset.blocks,
          structuredOutput: preset.structuredOutput,
          activePromptPresetId: preset.id,
        },
      });
      res.json({ ...promptPresetState(), config });
    }),
  );

  router.get(
    '/prompt-presets/export',
    asyncRoute(async (req, res) => {
      const id = asString(req.query?.id, '').trim();
      const presets = id ? [findPromptPreset(id)].filter(Boolean) : promptPresetState().presets;
      if (!presets.length) {
        throw new AppError('没有找到要导出的预设。', 404, 'PRESET_NOT_FOUND');
      }
      const text = exportPromptPresets(presets);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="nai-atelier-prompt-presets-${Date.now()}.json"`,
      );
      res.send(text);
    }),
  );

  router.post(
    '/prompt-presets/import',
    asyncRoute(async (req, res) => {
      const text = asString(req.body?.text, '');
      if (!text.trim()) throw new AppError('导入内容是空的。', 400, 'PRESET_IMPORT_EMPTY');

      let imported;
      try {
        imported = parseImportText(text);
      } catch (error) {
        throw new AppError(error.message, 400, 'PRESET_IMPORT_INVALID');
      }

      const merged = mergeImportedPresets({
        existing: getConfig().llm.promptPresets,
        imported,
      });
      await saveConfig({ llm: { promptPresets: merged.presets } });
      res.json({
        added: merged.added,
        skipped: merged.skipped,
        names: merged.names,
        ...promptPresetState(),
      });
    }),
  );

  /* 生成任务队列 & 同步/流式生成入口 ------------------------------------- */

  function wantsEventStream(req) {
    return (
      String(req.get('accept') || '').includes('text/event-stream') || req.query.stream === '1'
    );
  }

  function generateJobSpec(body) {
    const source = isPlainObject(body) ? body : {};
    const text = typeof source.text === 'string' ? source.text.trim() : '';
    const hasCharacters = Array.isArray(source.characters) && source.characters.length > 0;
    if (!text && !(source.skipLlm && hasCharacters)) {
      throw new AppError('请输入画面描述后再生成。', 400, 'EMPTY_INPUT');
    }
    if (text.length > MAX_INPUT_CHARS) {
      throw new AppError(
        `输入内容过长，最多支持 ${MAX_INPUT_CHARS} 个字符。`,
        400,
        'INPUT_TOO_LONG',
      );
    }
    return {
      kind: 'generate',
      text,
      albumId: galleryStore.resolveTargetAlbumId(source.albumId),
      options: {
        skipLlm: source.skipLlm === true,
        forceNewVariant: source.forceNewVariant === true,
        skills: Array.isArray(source.skills) ? normalizeSkillIds(source.skills) : undefined,
        characters: Array.isArray(source.characters) ? source.characters : undefined,
        references: Array.isArray(source.references) ? source.references : undefined,
        img2img: isPlainObject(source.img2img) ? source.img2img : undefined,
        overrides: isPlainObject(source.overrides) ? source.overrides : undefined,
      },
    };
  }

  function rerollJobSpec(body) {
    const source = isPlainObject(body) ? body : {};
    const recordId = asString(source.recordId, '').trim();
    const record = recordId ? galleryStore.findRecordById(recordId) : null;
    if (!record) {
      throw new AppError('没有找到这条记录，可能已被清理。', 404, 'RECORD_NOT_FOUND');
    }
    if (!record.userText) {
      throw new AppError('这条旧记录没有保存原始输入，无法重 roll Tags。', 400, 'RECORD_TEXT_MISSING');
    }
    return { kind: 'reroll', recordId: record.id, text: record.userText };
  }

  function renderRecordJobSpec(body) {
    const source = isPlainObject(body) ? body : {};
    const recordId = asString(source.recordId, '').trim();
    const variantId = asString(source.variantId, '').trim();
    const record = recordId ? galleryStore.findRecordById(recordId) : null;
    if (!record) {
      throw new AppError('没有找到这条记录，可能已被清理。', 404, 'RECORD_NOT_FOUND');
    }
    const variant = variantId ? record.variants.find((entry) => entry.id === variantId) : null;
    if (!variant) {
      throw new AppError('没有找到这个 Tag 版本。', 404, 'VARIANT_NOT_FOUND');
    }
    return {
      kind: 'render',
      recordId: record.id,
      variantId: variant.id,
      text: record.userText,
      albumId: galleryStore.resolveTargetAlbumId(source.albumId),
    };
  }

  function comicPanelJobSpec(body) {
    const source = isPlainObject(body) ? body : {};
    const comicId = asString(source.comicId, '').trim();
    const panelId = asString(source.panelId, '').trim();
    if (!comicId || !panelId) {
      throw new AppError('缺少漫画工程 ID 或分镜格 ID。', 400, 'COMIC_PANEL_REQUIRED');
    }
    return {
      kind: 'comic-panel',
      comicId,
      panelId,
      text: asString(source.label, '漫画分镜渲染'),
      albumId: galleryStore.resolveTargetAlbumId(source.albumId),
      options: isPlainObject(source.options) ? source.options : source,
    };
  }

  async function respondWithJob(req, res, spec) {
    if (!wantsEventStream(req)) {
      const job = jobQueue.enqueueJob(jobQueue.createJob(spec));
      const finished = await jobQueue.waitForJob(job);
      if (finished.status === 'done') {
        res.json({ result: finished.result });
        return;
      }
      const info = finished.error || { message: '生成失败。', code: 'GENERATE_FAILED' };
      const status = finished.status === 'canceled' ? 499 : finished.errorStatus || 500;
      res.status(status).json({ error: { message: info.message, code: info.code } });
      return;
    }

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    if (res.socket) res.socket.setNoDelay(true);

    let clientClosed = false;
    let heartbeat = null;
    let finished = false;
    const job = jobQueue.createJob(spec);

    const writeChunk = (chunk) => {
      if (clientClosed || res.writableEnded) return;
      try {
        res.write(chunk);
      } catch {
        clientClosed = true;
      }
    };

    const sendEvent = (event, payload) => {
      writeChunk(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    };

    const listener = (event, payload) => {
      if (event === 'stage') {
        sendEvent('stage', payload);
        return;
      }
      if (event === 'finish') {
        if (payload.status === 'done') {
          sendEvent('done', { result: payload.result });
        } else {
          sendEvent('error', {
            message: payload.error?.message || '生成失败。',
            code: payload.error?.code || 'GENERATE_FAILED',
          });
        }
        finished = true;
        if (heartbeat) {
          clearInterval(heartbeat);
          heartbeat = null;
        }
        job.listeners.delete(listener);
        if (!res.writableEnded) res.end();
      }
    };
    job.listeners.add(listener);

    heartbeat = setInterval(() => writeChunk(': heartbeat\n\n'), 15_000);
    if (typeof heartbeat.unref === 'function') heartbeat.unref();

    res.on('close', () => {
      clientClosed = true;
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      if (!finished) {
        try {
          jobQueue.cancelJob(job.id);
        } catch {
          // ignore
        }
        job.listeners.delete(listener);
      }
    });

    jobQueue.enqueueJob(job);

    const position = jobQueue.jobQueuePosition(job);
    if (position > 1 || (position === 1 && jobQueue.runningJob)) {
      sendEvent('stage', { stage: 'queued', message: job.message, progress: 0 });
    }
  }

  router.get(
    '/jobs',
    asyncRoute(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.json(jobQueue.publicJobList());
    }),
  );

  router.post(
    '/jobs',
    asyncRoute(async (req, res) => {
      const body = isPlainObject(req.body) ? req.body : {};
      let spec;
      if (body.kind === 'rerender') {
        spec = { kind: 'rerender', historyId: asString(body.historyId, ''), options: body };
      } else if (body.kind === 'reroll') {
        spec = rerollJobSpec(body);
      } else if (body.kind === 'render') {
        spec = renderRecordJobSpec(body);
      } else if (body.kind === 'comic-panel') {
        spec = comicPanelJobSpec(body);
      } else {
        spec = generateJobSpec(body);
      }
      const job = jobQueue.enqueueJob(jobQueue.createJob(spec));
      const list = jobQueue.publicJobList();
      res.status(202).json({ job: jobQueue.publicJob(job), queueLength: list.queueLength });
    }),
  );

  router.post(
    '/jobs/cancel-all',
    asyncRoute(async (req, res) => {
      res.json(jobQueue.cancelAllQueued());
    }),
  );

  router.post(
    '/jobs/:id/cancel',
    asyncRoute(async (req, res) => {
      const job = jobQueue.cancelJob(req.params.id);
      res.json({ job: jobQueue.publicJob(job), ...jobQueue.publicJobList() });
    }),
  );

  router.delete(
    '/jobs/:id',
    asyncRoute(async (req, res) => {
      const job = jobQueue.dismissJob(req.params.id);
      res.json({ deleted: job.id, ...jobQueue.publicJobList() });
    }),
  );

  router.post('/generate', (req, res, next) => {
    let spec;
    try {
      spec = generateJobSpec(req.body);
    } catch (error) {
      const info = publicErrorInfo(error);
      res.status(info.status).json({ error: { message: info.message, code: info.code } });
      return;
    }
    respondWithJob(req, res, spec).catch(next);
  });

  router.post('/history/:id/rerender', (req, res, next) => {
    const historyId = typeof req.params.id === 'string' ? req.params.id : '';
    const body = isPlainObject(req.body) ? req.body : {};
    respondWithJob(req, res, {
      kind: 'rerender',
      historyId,
      options: body,
    }).catch(next);
  });

  return router;
}

module.exports = {
  createRichCoreRouter,
  createCoreRouter,
};
