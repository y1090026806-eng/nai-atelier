'use strict';

const fs = require('node:fs/promises');
const express = require('express');
const { AppError, isPlainObject, asString } = require('../lib/store/fs-utils');

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

/**
 * 角色库（/api/characters）与精确参考图资产柜（/api/references）路由（v3.0）。
 * 挂载独立 32MB JSON 限额以支持高清参考图上传。
 */
function createAssetsRouter({ assetsStore, galleryStore }) {
  const router = express.Router();

  /* 角色库 --------------------------------------------------------------- */

  router.get('/characters', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ characters: assetsStore.listCharacters() });
  });

  router.post(
    '/characters',
    asyncRoute(async (req, res) => {
      const character = await assetsStore.saveCharacter(req.body);
      res.json({ character, characters: assetsStore.listCharacters() });
    }),
  );

  router.delete(
    '/characters/:id',
    asyncRoute(async (req, res) => {
      const deleted = await assetsStore.deleteCharacter(req.params.id);
      res.json({ deleted: deleted.id, characters: assetsStore.listCharacters() });
    }),
  );

  router.get('/characters/export', (req, res) => {
    const text = assetsStore.exportCharactersJson();
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="nai-atelier-characters-${Date.now()}.json"`,
    );
    res.send(text);
  });

  router.post(
    '/characters/import',
    asyncRoute(async (req, res) => {
      const text = asString(req.body?.text, '');
      if (!text.trim()) throw new AppError('导入内容为空。', 400, 'CHARACTER_IMPORT_EMPTY');
      const report = await assetsStore.importCharactersJson(text);
      res.json(report);
    }),
  );

  /* 参考图资产柜 --------------------------------------------------------- */

  router.get('/references', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ items: assetsStore.listReferences() });
  });

  router.post(
    '/references',
    asyncRoute(async (req, res) => {
      const body = isPlainObject(req.body) ? req.body : {};
      let asset;
      if (body.fromHistoryId) {
        const item = galleryStore.findHistoryItem(asString(body.fromHistoryId));
        if (!item) throw new AppError('没有找到源画廊作品。', 404, 'HISTORY_NOT_FOUND');
        const found = await galleryStore.findExistingOutputPath(item);
        if (!found) throw new AppError('源作品图片文件不存在。', 404, 'HISTORY_FILE_MISSING');
        const buffer = await fs.readFile(found.absolutePath);
        asset = await assetsStore.saveReferenceFromBuffer(buffer, {
          name: body.name || item.userText?.slice(0, 24) || item.filename,
          mode: body.mode || 'character&style',
          preferSameOutfit: body.preferSameOutfit,
          defaultStrength: body.defaultStrength,
          width: item.width,
          height: item.height,
        });
      } else {
        asset = await assetsStore.saveReferenceFromBase64(body.imageBase64, {
          name: body.name,
          mode: body.mode,
          preferSameOutfit: body.preferSameOutfit,
          defaultStrength: body.defaultStrength,
          width: body.width,
          height: body.height,
        });
      }
      res.status(201).json({ item: asset, items: assetsStore.listReferences() });
    }),
  );

  router.patch(
    '/references/:id',
    asyncRoute(async (req, res) => {
      const item = await assetsStore.updateReferenceMeta(req.params.id, req.body);
      res.json({ item, items: assetsStore.listReferences() });
    }),
  );

  router.delete(
    '/references/:id',
    asyncRoute(async (req, res) => {
      const removed = await assetsStore.deleteReference(req.params.id);
      res.json({ deleted: removed.id, items: assetsStore.listReferences() });
    }),
  );

  return router;
}

module.exports = {
  createAssetsRouter,
};
