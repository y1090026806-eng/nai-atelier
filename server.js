'use strict';

/**
 * NAI Atelier v3.0 — 本地 LLM Tags / 分镜编剧 × NovelAI V5 图像与漫画工作台。
 *
 * 模块化主入口：组装存储层（配置、画廊、角色与参考库、漫画工程、持久化队列）、
 * 编排引擎与 API 路由。主服务仅监听 127.0.0.1（同步端口仅在开启且带口令时启动）。
 */

const path = require('node:path');
const fs = require('node:fs/promises');
const express = require('express');
const cors = require('cors');

const { DEFAULT_CONFIG, normalizeConfig } = require('./lib/store/config-store');
const {
  AppError,
  clone,
  isPlainObject,
  readJsonFile,
  atomicWriteJson,
  createWriteQueue,
} = require('./lib/store/fs-utils');
const { createGalleryStore } = require('./lib/store/gallery-store');
const { createAssetsStore } = require('./lib/store/assets-store');
const { createComicsStore } = require('./lib/store/comics-store');
const { createJobQueue } = require('./lib/store/job-queue');
const { createEngine, publicErrorInfo: basePublicErrorInfo } = require('./lib/engine');

const { createRichCoreRouter, createCoreRouter } = require('./routes/api-core');
const { createGalleryRouter } = require('./routes/api-gallery');
const { createAssetsRouter } = require('./routes/api-assets');
const { createComicsRouter } = require('./routes/api-comics');

const APP_VERSION = require('./package.json').version;

const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(ROOT_DIR, 'data');
const OUTPUTS_DIR = process.env.OUTPUTS_DIR
  ? path.resolve(process.env.OUTPUTS_DIR)
  : path.join(ROOT_DIR, 'outputs');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');

const HOST = process.env.HOST || '127.0.0.1';
const rawPort = process.env.PORT;
const parsedPort = rawPort !== undefined && rawPort !== '' ? Number.parseInt(rawPort, 10) : 3000;
const PORT = Number.isInteger(parsedPort) && parsedPort >= 0 ? parsedPort : 3000;

const queueWrite = createWriteQueue();
let activeConfig = normalizeConfig(DEFAULT_CONFIG);
let storageReady = false;

function getConfig() {
  return activeConfig;
}

async function saveConfigDirect(normalized) {
  await queueWrite(() => atomicWriteJson(CONFIG_FILE, normalized));
  activeConfig = normalized;
  return clone(activeConfig);
}

async function saveConfig(rawBody) {
  if (!isPlainObject(rawBody)) {
    throw new AppError('配置格式无效，应为 JSON 对象。', 400, 'INVALID_CONFIG');
  }
  const incomingLlm = isPlainObject(rawBody.llm) ? { ...rawBody.llm } : {};
  // 手动覆盖 promptBlocks 且未显式指定预设 ID 时，自动解除旧预设绑定，回到自定义状态
  if (
    Object.prototype.hasOwnProperty.call(incomingLlm, 'promptBlocks') &&
    !Object.prototype.hasOwnProperty.call(incomingLlm, 'activePromptPresetId')
  ) {
    incomingLlm.activePromptPresetId = '';
  }
  const candidate = {
    llm: {
      ...activeConfig.llm,
      ...incomingLlm,
    },
    novelai: {
      ...activeConfig.novelai,
      ...(isPlainObject(rawBody.novelai) ? rawBody.novelai : {}),
    },
    sync: {
      ...activeConfig.sync,
      ...(isPlainObject(rawBody.sync) ? rawBody.sync : {}),
    },
  };
  return saveConfigDirect(normalizeConfig(candidate));
}

function publicErrorInfo(error) {
  if (error?.expose && Number.isInteger(error?.statusCode)) {
    return {
      status: error.statusCode,
      code: error.code || 'REQUEST_ERROR',
      message: error.message || '请求被拒绝。',
    };
  }
  return basePublicErrorInfo(error);
}

const galleryStore = createGalleryStore({
  dataDir: DATA_DIR,
  outputsDir: OUTPUTS_DIR,
  appVersion: APP_VERSION,
  queueWrite,
  getConfig,
  saveConfigDirect,
});

const assetsStore = createAssetsStore({
  dataDir: DATA_DIR,
  queueWrite,
});

const comicsStore = createComicsStore({
  dataDir: DATA_DIR,
  queueWrite,
});

const engine = createEngine({
  getConfig,
  galleryStore,
  assetsStore,
  comicsStore,
});

const jobQueue = createJobQueue({
  dataDir: DATA_DIR,
  queueWrite,
  getTimeouts: () => ({
    llmTimeoutSeconds: activeConfig.llm.timeoutSeconds,
    naiTimeoutSeconds: activeConfig.novelai.timeoutSeconds,
  }),
  executeJobSpec: (job, onStage, signal) => engine.executeJobSpec(job, onStage, signal),
  publicErrorInfo,
});

async function initializeStorage() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.mkdir(OUTPUTS_DIR, { recursive: true });

  const rawConfig = await readJsonFile(CONFIG_FILE, null);
  activeConfig = normalizeConfig(rawConfig);
  await atomicWriteJson(CONFIG_FILE, activeConfig);

  await assetsStore.init();
  await comicsStore.init();
  await galleryStore.init();
  await jobQueue.init();

  storageReady = true;
}

/* Express 应用组装 ------------------------------------------------------- */

const app = express();
app.disable('x-powered-by');

const LOCAL_ORIGIN_RE = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;
app.use(
  cors({
    origin(origin, callback) {
      if (!origin || LOCAL_ORIGIN_RE.test(origin)) {
        callback(null, true);
        return;
      }
      const error = new Error('仅允许来自 localhost 的跨域请求。');
      error.statusCode = 403;
      error.code = 'CORS_FORBIDDEN';
      error.expose = true;
      callback(error);
    },
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Accept'],
    maxAge: 600,
  }),
);

// 仅需上传高清 PNG Base64 的专门接口使用 32MB 限额，其余所有接口严格保持 2MB 防护。
const bigJson = express.json({ limit: '32mb' });
app.post('/api/png/inspect', bigJson);
app.post('/api/references', bigJson);
app.post('/api/characters/import', bigJson);
app.post('/api/comics', bigJson);
app.post('/api/comics/:id/export', bigJson);
app.post('/api/jobs', bigJson);

app.use(express.json({ limit: '2mb' }));

app.use('/api', createRichCoreRouter());
app.use('/api', createAssetsRouter({ assetsStore, galleryStore }));
app.use('/api', createComicsRouter({ comicsStore, galleryStore, jobQueue, engine }));
app.use(
  '/api',
  createCoreRouter({
    appVersion: APP_VERSION,
    isStorageReady: () => storageReady,
    getConfig,
    saveConfig,
    galleryStore,
    jobQueue,
    engine,
    publicErrorInfo,
  }),
);
app.use('/api', createGalleryRouter({ getConfig, saveConfigDirect, galleryStore }));

app.use(
  '/trash-files',
  express.static(galleryStore.trashDir, {
    index: false,
    dotfiles: 'allow',
    setHeaders(res) {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'no-store');
    },
  }),
);

app.use(
  '/reference-files',
  express.static(assetsStore.referencesDir, {
    index: false,
    dotfiles: 'deny',
    maxAge: '7d',
    setHeaders(res) {
      res.setHeader('X-Content-Type-Options', 'nosniff');
    },
  }),
);

app.use(
  '/outputs',
  express.static(OUTPUTS_DIR, {
    index: false,
    dotfiles: 'deny',
    maxAge: '7d',
    immutable: true,
    setHeaders(res) {
      res.setHeader('X-Content-Type-Options', 'nosniff');
    },
  }),
);

app.use(
  express.static(PUBLIC_DIR, {
    index: 'index.html',
    extensions: ['html'],
    setHeaders(res) {
      res.setHeader('Cache-Control', 'no-store, must-revalidate');
    },
  }),
);

app.use((req, res) => {
  if (req.path.startsWith('/api/')) {
    res.status(404).json({ error: { message: '接口不存在。', code: 'NOT_FOUND' } });
    return;
  }
  res.status(404).type('text/plain; charset=utf-8').send('404 Not Found');
});

app.use((error, req, res, next) => {
  if (res.headersSent) {
    next(error);
    return;
  }
  if (error?.type === 'entity.parse.failed') {
    res.status(400).json({ error: { message: '请求体不是合法的 JSON。', code: 'INVALID_JSON' } });
    return;
  }
  if (error?.type === 'entity.too.large') {
    res.status(413).json({ error: { message: '请求体过大。', code: 'BODY_TOO_LARGE' } });
    return;
  }
  const info = publicErrorInfo(error);
  res.status(info.status).json({ error: { message: info.message, code: info.code } });
});

async function bootstrap(options = {}) {
  await initializeStorage();
  const listenHost = typeof options.host === 'string' && options.host.trim() ? options.host.trim() : HOST;
  const listenPort =
    Number.isInteger(options.port) && options.port >= 0 ? options.port : PORT;
  return new Promise((resolve, reject) => {
    const server = app.listen(listenPort, listenHost, () => {
      const addr = server.address();
      const actualPort = addr && typeof addr === 'object' ? addr.port : listenPort;
      console.log('');
      console.log(`  NAI Atelier v${APP_VERSION}  ·  LLM × NovelAI Studio`);
      console.log(`  Local     http://${listenHost}:${actualPort}`);
      console.log(`  Config    ${CONFIG_FILE}`);
      console.log(`  Outputs   ${OUTPUTS_DIR}`);
      console.log('  Press Ctrl+C to stop.');
      console.log('');
      galleryStore.startSyncServer();
      resolve(server);
    });
    server.on('error', (error) => {
      if (error.code === 'EADDRINUSE') {
        const err = new Error(`端口 ${listenPort} 已被占用。请通过 PORT 环境变量指定其他端口。`);
        err.code = 'EADDRINUSE';
        reject(err);
        return;
      }
      reject(error);
    });
  });
}

function shutdown(server) {
  try {
    galleryStore.stopSyncServer();
  } catch {
    // 忽略同步服务关闭异常
  }
  if (!server || typeof server.close !== 'function') {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const timer = setTimeout(done, 3000);
    timer.unref?.();
    try {
      server.closeAllConnections?.();
      server.close(() => {
        clearTimeout(timer);
        done();
      });
    } catch {
      clearTimeout(timer);
      done();
    }
  });
}

function getRuntimeStatus() {
  return {
    runningJob: Boolean(jobQueue.runningJob),
    dataDir: DATA_DIR,
    outputsDir: OUTPUTS_DIR,
    host: HOST,
  };
}

if (require.main === module) {
  bootstrap().catch((error) => {
    console.error('[startup]', error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  app,
  bootstrap,
  shutdown,
  getRuntimeStatus,
  initializeStorage,
  normalizeConfig,
};
