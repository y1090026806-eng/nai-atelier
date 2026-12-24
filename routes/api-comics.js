'use strict';

const express = require('express');
const { stripDataUrlPrefix } = require('../lib/nai/reference');
const { AppError, isPlainObject, asString } = require('../lib/store/fs-utils');

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

/**
 * 分镜与三合一漫画工作台路由（/api/comics，v3.0）。
 * 挂载独立 32MB JSON 限额以支持长条漫与高清单页 PNG 合成归档。
 */
function createComicsRouter({ comicsStore, galleryStore, jobQueue, engine }) {
  const router = express.Router();

  router.get('/comics', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ comics: comicsStore.list() });
  });

  router.get('/comics/:id', (req, res) => {
    const comic = comicsStore.find(req.params.id);
    if (!comic) throw new AppError('没有找到该漫画工程。', 404, 'COMIC_NOT_FOUND');
    res.setHeader('Cache-Control', 'no-store');
    res.json({ comic });
  });

  /** AI 分镜编剧：把一段自然语言拆解为分镜格与台词，并直接新建或更新漫画工程。 */
  router.post(
    '/comics/plan',
    asyncRoute(async (req, res) => {
      const body = isPlainObject(req.body) ? req.body : {};
      const format = asString(body.format, 'webtoon');
      const existing = body.comicId ? comicsStore.find(asString(body.comicId)) : null;
      const effectiveStyleTags =
        typeof body.styleTags === 'string' ? body.styleTags : existing?.styleTags || '';
      const effectiveStyleRefId =
        body.styleReferenceAssetId !== undefined
          ? asString(body.styleReferenceAssetId)
          : existing?.styleReferenceAssetId || '';
      const planned = await engine.planComicPanels({
        synopsis: body.synopsis,
        format,
        panelCount: body.panelCount,
        sceneAnchor: body.sceneAnchor,
        styleTags: effectiveStyleTags,
        styleReferenceAssetId: effectiveStyleRefId,
        castCharacterIds: body.castCharacterIds,
      });

      if (body.save === false) {
        res.json({ plan: planned });
        return;
      }

      const saved = await comicsStore.save({
        ...(existing || {}),
        id: existing ? existing.id : undefined,
        title: asString(body.title, '').trim() || planned.title || existing?.title || '新分镜漫画',
        format,
        synopsis: asString(body.synopsis, ''),
        sceneAnchor: asString(body.sceneAnchor, '').trim() || planned.sceneAnchor || '',
        styleTags: typeof body.styleTags === 'string' ? body.styleTags : existing?.styleTags,
        styleReferenceAssetId:
          body.styleReferenceAssetId !== undefined
            ? body.styleReferenceAssetId
            : existing?.styleReferenceAssetId || '',
        castCharacterIds: Array.isArray(body.castCharacterIds)
          ? body.castCharacterIds
          : existing?.castCharacterIds || [],
        panels: planned.panels,
      });

      res.status(existing ? 200 : 201).json({
        comic: saved,
        comics: comicsStore.list(),
      });
    }),
  );

  router.post(
    '/comics',
    asyncRoute(async (req, res) => {
      const comic = await comicsStore.save(req.body);
      res.json({ comic, comics: comicsStore.list() });
    }),
  );

  router.patch(
    '/comics/:id/panels/:panelId',
    asyncRoute(async (req, res) => {
      const result = await comicsStore.updatePanel(req.params.id, req.params.panelId, req.body);
      res.json(result);
    }),
  );

  /** 将单个分镜格或整部漫画的所有待出图分镜格批量排入持久化生成队列。 */
  router.post(
    '/comics/:id/enqueue',
    asyncRoute(async (req, res) => {
      const comic = comicsStore.find(req.params.id);
      if (!comic) throw new AppError('没有找到该漫画工程。', 404, 'COMIC_NOT_FOUND');

      const body = isPlainObject(req.body) ? req.body : {};
      const panelIds = Array.isArray(body.panelIds) && body.panelIds.length
        ? body.panelIds
        : body.onlyMissing === true
          ? comic.panels.filter((p) => !p.selectedImageId).map((p) => p.id)
          : comic.panels.map((p) => p.id);

      const targets = panelIds
        .map((pid) => comic.panels.find((p) => p.id === pid))
        .filter(Boolean);
      if (targets.length === 0) {
        throw new AppError('没有需要入队生成的分镜格。', 400, 'COMIC_NO_PANELS_TO_RENDER');
      }

      const albumId = galleryStore.resolveTargetAlbumId(body.albumId);
      const enqueued = [];
      for (const panel of targets) {
        const job = jobQueue.enqueueJob(
          jobQueue.createJob({
            kind: 'comic-panel',
            label: `分镜 #${panel.index} · ${comic.title.slice(0, 14)}`,
            comicId: comic.id,
            panelId: panel.id,
            text: `${comic.title} · 第 ${panel.index} 格：${panel.captionTitle}`,
            albumId,
            options: {
              model: body.model || undefined,
              useReferences: body.useReferences !== false,
              img2img: isPlainObject(body.img2img) ? body.img2img : undefined,
            },
          }),
        );
        enqueued.push(jobQueue.publicJob(job));
      }

      res.status(202).json({
        enqueuedCount: enqueued.length,
        jobs: enqueued,
        ...jobQueue.publicJobList(),
      });
    }),
  );

  /** 将前端 Canvas 拼版与气泡嵌字合成好的成品漫画 PNG 存入画廊与画册。 */
  router.post(
    '/comics/:id/export',
    asyncRoute(async (req, res) => {
      const comic = comicsStore.find(req.params.id);
      if (!comic) throw new AppError('没有找到该漫画工程。', 404, 'COMIC_NOT_FOUND');

      const body = isPlainObject(req.body) ? req.body : {};
      const clean = stripDataUrlPrefix(body.imageBase64);
      if (!clean) throw new AppError('合成的漫画图片数据为空。', 400, 'COMIC_EXPORT_EMPTY');
      const buffer = Buffer.from(clean, 'base64');

      const item = await galleryStore.saveComposedImageToGallery({
        buffer,
        extension: 'png',
        albumId: body.albumId ?? null,
        comicId: comic.id,
        title: `${comic.title}（成漫）`,
        userText: comic.synopsis || comic.title,
        prompt: [comic.styleTags, comic.sceneAnchor].filter(Boolean).join(', ') || 'comic page',
        width: Number(body.width) || comic.layout.pageWidth,
        height: Number(body.height) || 1600,
      });

      const updatedComic = await comicsStore.attachExportedImage(comic.id, item.id);
      res.status(201).json({ item, comic: updatedComic });
    }),
  );

  router.delete(
    '/comics/:id',
    asyncRoute(async (req, res) => {
      const removed = await comicsStore.remove(req.params.id);
      res.json({ deleted: removed.id, comics: comicsStore.list() });
    }),
  );

  return router;
}

module.exports = {
  createComicsRouter,
};
