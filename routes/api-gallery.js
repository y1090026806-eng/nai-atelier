'use strict';

const express = require('express');
const { sidecarNameForFilename } = require('../lib/png-metadata');
const { normalizeSyncSettings, normalizeConfig } = require('../lib/store/config-store');
const { AppError, clone, isPlainObject, asString } = require('../lib/store/fs-utils');

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function createGalleryRouter({ getConfig, saveConfigDirect, galleryStore }) {
  const router = express.Router();

  /* 历史作品与画廊操作 --------------------------------------------------- */

  router.get(
    '/history',
    asyncRoute(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.json({ items: galleryStore.listHistory() });
    }),
  );

  router.post(
    '/history/:id/album',
    asyncRoute(async (req, res) => {
      const item = await galleryStore.moveHistoryItemToAlbum(
        req.params.id,
        req.body?.albumId ?? null,
      );
      res.json({ item: clone(item) });
    }),
  );

  router.delete(
    '/history/:id',
    asyncRoute(async (req, res) => {
      const result = await galleryStore.deleteHistoryItem(req.params.id, {
        permanent: req.query.permanent === '1',
      });
      res.json({
        deleted: result.item.id,
        filename: result.item.filename,
        trashed: result.trashed,
      });
    }),
  );

  router.post(
    '/history/order',
    asyncRoute(async (req, res) => {
      const items = await galleryStore.reorderHistoryItems(req.body?.ids);
      res.json({ items });
    }),
  );

  router.post(
    '/history/batch-album',
    asyncRoute(async (req, res) => {
      const result = await galleryStore.moveHistoryItemsToAlbum(
        req.body?.ids,
        req.body?.albumId ?? null,
      );
      res.json({ ...result, albums: galleryStore.publicAlbumList() });
    }),
  );

  router.post(
    '/history/batch-delete',
    asyncRoute(async (req, res) => {
      const result = await galleryStore.batchTrashHistoryItems(req.body?.ids);
      res.json({ ...result, albums: galleryStore.publicAlbumList() });
    }),
  );

  /** 新增：打包下载原图 PNG（及可选配套 JSON）为 ZIP。 */
  router.get(
    '/history/archive',
    asyncRoute(async (req, res) => {
      const idsParam = asString(req.query?.ids, '').trim();
      const ids = idsParam ? idsParam.split(',').map((s) => s.trim()).filter(Boolean) : null;
      const albumId = asString(req.query?.albumId, '').trim() || null;
      const includeMetadata = req.query?.meta !== '0';
      const { buffer, count } = await galleryStore.buildImagesArchive({
        ids,
        albumId,
        includeMetadata,
      });
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="nai-atelier-images-${stamp}.zip"`,
      );
      res.setHeader('X-Image-Count', String(count));
      res.setHeader('Cache-Control', 'no-store');
      res.send(buffer);
    }),
  );

  /* 创作记录 ------------------------------------------------------------- */

  router.get(
    '/records',
    asyncRoute(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.json({ records: galleryStore.publicRecordList() });
    }),
  );

  router.get(
    '/records/:id',
    asyncRoute(async (req, res) => {
      const record = galleryStore.findRecordById(req.params.id);
      if (!record) {
        throw new AppError('没有找到这条记录，可能已被清理。', 404, 'RECORD_NOT_FOUND');
      }
      res.setHeader('Cache-Control', 'no-store');
      res.json({ record: galleryStore.publicRecord(record) });
    }),
  );

  router.patch(
    '/records/:id/variants/:variantId',
    asyncRoute(async (req, res) => {
      const { record, variant } = await galleryStore.updateRecordVariant(
        req.params.id,
        req.params.variantId,
        req.body,
      );
      res.json({
        record: galleryStore.publicRecord(record),
        variant: clone(variant),
      });
    }),
  );

  /* 画册 ----------------------------------------------------------------- */

  router.get(
    '/albums',
    asyncRoute(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.json({ albums: galleryStore.publicAlbumList() });
    }),
  );

  router.post(
    '/albums',
    asyncRoute(async (req, res) => {
      const album = await galleryStore.createAlbum(req.body?.name);
      res.status(201).json({ album, albums: galleryStore.publicAlbumList() });
    }),
  );

  router.post(
    '/albums/:id',
    asyncRoute(async (req, res) => {
      const album = await galleryStore.renameAlbum(req.params.id, req.body?.name);
      res.json({ album, albums: galleryStore.publicAlbumList() });
    }),
  );

  router.post(
    '/albums/:id/cover',
    asyncRoute(async (req, res) => {
      const album = await galleryStore.setAlbumCover(req.params.id, req.body?.historyId ?? null);
      res.json({ album, albums: galleryStore.publicAlbumList() });
    }),
  );

  router.delete(
    '/albums/:id',
    asyncRoute(async (req, res) => {
      const result = await galleryStore.deleteAlbum(req.params.id);
      res.json({ ...result, albums: galleryStore.publicAlbumList() });
    }),
  );

  /* 元数据导出 ----------------------------------------------------------- */

  router.get(
    '/history/:id/metadata',
    asyncRoute(async (req, res) => {
      const item = galleryStore.findHistoryItem(req.params.id);
      if (!item) {
        throw new AppError('没有找到这条历史记录，可能已被清理。', 404, 'HISTORY_NOT_FOUND');
      }
      const metadata = galleryStore.getMetadataSnapshot(item);
      if (req.query.download === '1') {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="${sidecarNameForFilename(item.filename)}"`,
        );
        res.send(`${JSON.stringify(metadata, null, 2)}\n`);
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      res.json({ metadata });
    }),
  );

  router.post(
    '/metadata/sync',
    asyncRoute(async (req, res) => {
      const result = await galleryStore.syncMetadataBatch(req.body?.ids);
      res.json(result);
    }),
  );

  router.get(
    '/metadata/archive',
    asyncRoute(async (req, res) => {
      const { buffer, count } = galleryStore.buildMetadataArchive();
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="nai-atelier-metadata-${stamp}.zip"`,
      );
      res.setHeader('X-Metadata-Count', String(count));
      res.setHeader('Cache-Control', 'no-store');
      res.send(buffer);
    }),
  );

  /* 回收站 --------------------------------------------------------------- */

  router.get(
    '/trash',
    asyncRoute(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.json({ items: galleryStore.publicTrashList() });
    }),
  );

  router.post(
    '/trash/:id/restore',
    asyncRoute(async (req, res) => {
      const item = await galleryStore.restoreTrashItem(req.params.id);
      res.json({ item: clone(item), items: galleryStore.publicTrashList() });
    }),
  );

  router.delete(
    '/trash/:id',
    asyncRoute(async (req, res) => {
      const record = await galleryStore.deleteTrashItem(req.params.id);
      res.json({ deleted: record.id, items: galleryStore.publicTrashList() });
    }),
  );

  router.delete(
    '/trash',
    asyncRoute(async (req, res) => {
      const result = await galleryStore.emptyTrash();
      res.json({ ...result, items: [] });
    }),
  );

  /* 提示词收藏库 --------------------------------------------------------- */

  router.get(
    '/prompts',
    asyncRoute(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.json({ prompts: galleryStore.listPrompts() });
    }),
  );

  router.post(
    '/prompts',
    asyncRoute(async (req, res) => {
      const prompt = await galleryStore.savePrompt(req.body);
      res.json({ prompt: clone(prompt), prompts: galleryStore.listPrompts() });
    }),
  );

  router.delete(
    '/prompts/:id',
    asyncRoute(async (req, res) => {
      const prompt = await galleryStore.deletePrompt(req.params.id);
      res.json({ deleted: prompt.id, prompts: galleryStore.listPrompts() });
    }),
  );

  /* 设备间同步 ----------------------------------------------------------- */

  router.get('/sync/status', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ status: galleryStore.syncStatus() });
  });

  router.post(
    '/sync/settings',
    asyncRoute(async (req, res) => {
      const incoming = isPlainObject(req.body) ? req.body : {};
      const activeConfig = getConfig();
      const current = activeConfig.sync;
      const next = normalizeSyncSettings({
        ...current,
        enabled: typeof incoming.enabled === 'boolean' ? incoming.enabled : current.enabled,
        port: incoming.port === undefined ? current.port : incoming.port,
        deviceName: incoming.deviceName === undefined ? current.deviceName : incoming.deviceName,
        token: incoming.regenerateToken
          ? ''
          : incoming.token === undefined
            ? current.token
            : incoming.token,
      });
      const updated = normalizeConfig({ ...activeConfig, sync: next });
      await saveConfigDirect(updated);
      galleryStore.startSyncServer();
      res.json({ config: clone(updated.sync), status: galleryStore.syncStatus() });
    }),
  );

  router.post(
    '/sync/run',
    asyncRoute(async (req, res) => {
      const peerUrl = isPlainObject(req.body) ? req.body.peerUrl : '';
      const result = await galleryStore.runLibrarySync(peerUrl);
      res.json({ result, status: galleryStore.syncStatus() });
    }),
  );

  router.post(
    '/sync/peer-check',
    asyncRoute(async (req, res) => {
      const peerUrl = isPlainObject(req.body) ? req.body.peerUrl : '';
      res.json(await galleryStore.peerCheck(peerUrl));
    }),
  );

  return router;
}

module.exports = {
  createGalleryRouter,
};
