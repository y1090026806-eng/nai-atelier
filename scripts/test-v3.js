'use strict';

/**
 * NAI Atelier v3.0 专项自动化验证套件（纯临时目录 + 假上游，零真实 Key / 零网络消耗）。
 *
 * 覆盖四大支柱与架构升级：
 * 1. V5 / V4.5 Precise Reference 协议层（6 种模式、V4.5 降级折叠、V5 Multipart 二进制分片与 HMAC cache_secret_key）
 * 2. Image2Image 图生图 & 灯箱一键原图转 Img2Img 升格（V4.5 草稿 -> V5 Full）
 * 3. 双锚点角色设定库（多套换装 Outfits + 角色/服装参考图自动挂载 + JSON 导入导出）与参考图资产柜
 * 4. 外部 PNG 元数据解析器（官方 NovelAI Comment / A1111 parameters / NAI-Atelier 内嵌块）
 * 5. AI 分镜编剧与三合一漫画工程（Webtoon / 四格 / 黑白日漫分格 / 独立台词气泡 / 成品成漫 PNG 归档）
 * 6. 持久化任务队列崩溃恢复（running/queued -> interrupted）与原图打包 ZIP 归档
 * 7. 模块化前端静态资源完整性校验
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const AdmZip = require('adm-zip');

const ROOT = path.resolve(__dirname, '..');
const APP_VERSION = require(path.join(ROOT, 'package.json')).version;
const { resolveCapabilities, DIRECTOR_SIZES, DIRECTOR_BUCKETS } = require('../lib/nai/capabilities');
const {
  buildDirectorReferenceParams,
  buildImg2ImgParams,
  extractMultipartImageParts,
} = require('../lib/nai/reference');
const { buildGenerationPayload } = require('../lib/nai/payload');
const {
  PNG_SIGNATURE,
  buildPngTextChunk,
  inspectPngGenerationInfo,
} = require('../lib/png-metadata');

// 1x1 合法透明 PNG
const SAMPLE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const SAMPLE_PNG_B64 = SAMPLE_PNG.toString('base64');

function injectPngTextChunks(basePng, pairs) {
  const iendOffset = basePng.length - 12;
  return Buffer.concat([
    basePng.subarray(0, iendOffset),
    ...pairs.map(({ keyword, text }) => buildPngTextChunk(keyword, text)),
    basePng.subarray(iendOffset),
  ]);
}

const SAMPLE_PNG_ALT = injectPngTextChunks(SAMPLE_PNG, [{ keyword: 'Comment', text: 'alt-image' }]);
const SAMPLE_PNG_ALT_B64 = SAMPLE_PNG_ALT.toString('base64');

let passed = 0;
let failed = 0;

function check(label, condition, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${label}`);
  } else {
    failed += 1;
    console.error(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

/* 极简 MessagePack + V5 帧编码器（仅用于假 NovelAI V5 流式上游） ---------- */

function encodeMsgpack(value) {
  if (value === null || value === undefined) return Buffer.from([0xc0]);
  if (typeof value === 'boolean') return Buffer.from([value ? 0xc3 : 0xc2]);
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      const buf = Buffer.alloc(9);
      buf[0] = 0xcb;
      buf.writeDoubleBE(value, 1);
      return buf;
    }
    if (value >= 0 && value < 0x80) return Buffer.from([value]);
    if (value >= 0 && value < 0x100) return Buffer.from([0xcc, value]);
    if (value >= 0 && value < 0x10000) {
      const buf = Buffer.alloc(3);
      buf[0] = 0xcd;
      buf.writeUInt16BE(value, 1);
      return buf;
    }
    const buf = Buffer.alloc(5);
    buf[0] = 0xce;
    buf.writeUInt32BE(value >>> 0, 1);
    return buf;
  }
  if (typeof value === 'string') {
    const text = Buffer.from(value, 'utf8');
    if (text.length < 32) return Buffer.concat([Buffer.from([0xa0 | text.length]), text]);
    if (text.length < 0x100) return Buffer.concat([Buffer.from([0xd9, text.length]), text]);
    const head = Buffer.alloc(3);
    head[0] = 0xda;
    head.writeUInt16BE(text.length, 1);
    return Buffer.concat([head, text]);
  }
  if (Buffer.isBuffer(value)) {
    if (value.length < 0x100) return Buffer.concat([Buffer.from([0xc4, value.length]), value]);
    const head = Buffer.alloc(3);
    head[0] = 0xc5;
    head.writeUInt16BE(value.length, 1);
    return Buffer.concat([head, value]);
  }
  if (Array.isArray(value)) {
    const head = Buffer.from([0x90 | value.length]);
    return Buffer.concat([head, ...value.map(encodeMsgpack)]);
  }
  const entries = Object.entries(value);
  const head = Buffer.from([0x80 | entries.length]);
  const parts = [head];
  for (const [k, v] of entries) parts.push(encodeMsgpack(k), encodeMsgpack(v));
  return Buffer.concat(parts);
}

function encodeV5Frame(obj) {
  const payload = encodeMsgpack(obj);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(payload.length, 0);
  return Buffer.concat([len, payload]);
}

function parseIncomingMultipart(rawBuffer, contentType) {
  const m = /boundary=([^;\s]+)/i.exec(contentType || '');
  if (!m) return { parts: [], requestJson: null };
  const boundary = `--${m[1].replace(/^"|"$/g, '')}`;
  const rawStr = rawBuffer.toString('latin1');
  const chunks = rawStr.split(boundary).slice(1, -1);
  const parts = [];
  let requestJson = null;

  for (const chunk of chunks) {
    const trimmed = chunk.replace(/^\r\n/, '').replace(/\r\n$/, '');
    const sepIdx = trimmed.indexOf('\r\n\r\n');
    if (sepIdx < 0) continue;
    const headerText = trimmed.slice(0, sepIdx);
    const bodyLatin1 = trimmed.slice(sepIdx + 4);
    const nameMatch = /name="([^"]+)"/i.exec(headerText);
    const name = nameMatch ? nameMatch[1] : '';
    const bodyBuf = Buffer.from(bodyLatin1, 'latin1');
    parts.push({ name, headers: headerText, size: bodyBuf.length, buffer: bodyBuf });
    if (name === 'request') {
      requestJson = JSON.parse(bodyBuf.toString('utf8'));
    }
  }
  return { parts, requestJson };
}

/* 1. 协议纯函数单元测试 --------------------------------------------------- */

function runProtocolUnitTests() {
  check('能力表包含 3 个 V4.5 画布与 97 个 V5 1MP 标准桶', DIRECTOR_SIZES.length === 3 && DIRECTOR_BUCKETS.length === 97);

  const v5Caps = resolveCapabilities('nai-diffusion-5-full');
  const v5MedCaps = resolveCapabilities('nai-diffusion-5-full-medium');
  const v45Caps = resolveCapabilities('nai-diffusion-4-5-full');

  check(
    'V5 Full 支持 Precise Reference (v5-bucket) + Outfit + Img2Img',
    v5Caps.supportsPreciseReference === true &&
      v5Caps.preciseReferenceMode === 'v5-bucket' &&
      v5Caps.supportsOutfitReference === true &&
      v5Caps.supportsImg2Img === true,
  );
  check('V5 Full Medium 明确禁用 Precise Reference', v5MedCaps.supportsPreciseReference === false);
  check(
    'V4.5 支持 Precise Reference (v45-padded) 但禁用 Outfit',
    v45Caps.supportsPreciseReference === true &&
      v45Caps.preciseReferenceMode === 'v45-padded' &&
      v45Caps.supportsOutfitReference === false,
  );

  const v5Refs = buildDirectorReferenceParams(
    [
      { imageBase64: SAMPLE_PNG_B64, mode: 'character', preferSameOutfit: true, strength: 2.5 },
      { imageBase64: SAMPLE_PNG_B64, mode: 'character&style', preferSameOutfit: false, strength: 1.2 },
      { imageBase64: SAMPLE_PNG_B64, mode: 'outfit', strength: 3.0 },
      { imageBase64: SAMPLE_PNG_B64, mode: 'style', strength: 0.8 },
    ],
    v5Caps,
  );
  const v5Modes = v5Refs.params.director_reference_descriptions.map((d) => d.caption.base_caption);
  check(
    'V5 Precise Reference 准确映射 4 种模式及服装保留后缀',
    JSON.stringify(v5Modes) ===
      JSON.stringify(['character_mainoutfit', 'character&style_anyoutfit', 'costume', 'style']) &&
      JSON.stringify(v5Refs.params.director_reference_strength_values) === JSON.stringify([2.5, 1.2, 3, 0.8]) &&
      JSON.stringify(v5Refs.params.director_reference_secondary_strength_values) === JSON.stringify([0, 0, 0, 0]),
    JSON.stringify(v5Modes),
  );

  const v45Refs = buildDirectorReferenceParams(
    [
      { imageBase64: SAMPLE_PNG_B64, mode: 'character', preferSameOutfit: true, strength: 2.5, fidelity: 0.75 },
      { imageBase64: SAMPLE_PNG_B64, mode: 'outfit', strength: 1.0 },
    ],
    v45Caps,
  );
  check(
    'V4.5 自动折叠服装后缀、跳过 V5 专属 outfit 并计算 1-fidelity 次级强度',
    v45Refs.activeCount === 1 &&
      v45Refs.estimatedExtraAnlas === 5 &&
      v45Refs.warnings.length === 1 &&
      v45Refs.params.director_reference_descriptions[0].caption.base_caption === 'character' &&
      v45Refs.params.director_reference_strength_values[0] === 1 &&
      v45Refs.params.director_reference_secondary_strength_values[0] === 0.25,
    JSON.stringify(v45Refs),
  );

  const i2iParams = buildImg2ImgParams({ imageBase64: `data:image/png;base64,${SAMPLE_PNG_B64}`, strength: 0.55, noise: 0.1 }, 12345);
  check(
    'Img2Img 参数构造正确并剥离 DataURL 头',
    i2iParams?.image === SAMPLE_PNG_B64 &&
      i2iParams.strength === 0.55 &&
      i2iParams.noise === 0.1 &&
      i2iParams.extra_noise_seed === 12345 &&
      i2iParams.color_correct === true,
  );

  const builtV5 = buildGenerationPayload({
    novai: {
      model: 'nai-diffusion-5-full',
      sampler: 'k_euler_ancestral',
      noiseSchedule: 'karras',
      steps: 28,
      scale: 5,
      cfgRescale: 0,
      width: 832,
      height: 1216,
      ucPresetId: 'heavy',
      qualityPresetId: 'standard',
    },
    compiled: { positive: '1girl, solo', negative: 'lowres', characters: [] },
    capabilities: v5Caps,
    seed: 777,
    references: [{ imageBase64: SAMPLE_PNG_ALT_B64, mode: 'character&style', preferSameOutfit: true, strength: 1 }],
    img2img: { imageBase64: SAMPLE_PNG_B64, strength: 0.6, noise: 0 },
  });

  check(
    'V5 Multipart 提取器将原图与参考图剥离为前置二进制分片并生成 64 位 HMAC 密钥',
    builtV5.payload.action === 'img2img' &&
      builtV5.files.length === 2 &&
      builtV5.files[0].name === 'image' &&
      builtV5.files[1].name === 'director_ref_0' &&
      builtV5.payload.parameters.image === 'image' &&
      /^[0-9a-f]{64}$/.test(builtV5.payload.parameters.image_cache_secret_key) &&
      !('director_reference_images' in builtV5.payload.parameters) &&
      builtV5.payload.parameters.director_reference_images_cached?.[0]?.data === 'director_ref_0' &&
      /^[0-9a-f]{64}$/.test(builtV5.payload.parameters.director_reference_images_cached?.[0]?.cache_secret_key),
    JSON.stringify(builtV5.payload.parameters),
  );
}

/* 2. 端到端 HTTP 集成测试 ------------------------------------------------- */

async function runIntegrationTests() {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'nai-atelier-v3-test-'));
  const dataDir = path.join(tmpRoot, 'data');
  const outputsDir = path.join(tmpRoot, 'outputs');
  await fsp.mkdir(dataDir, { recursive: true });
  await fsp.mkdir(outputsDir, { recursive: true });

  const naiV5Calls = [];
  const naiLegacyCalls = [];
  const llmCalls = [];

  // 启动假 LLM + 假 NovelAI (同时支持 V5 stream multipart 与 V4.5 ZIP)
  const mockServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);

      if (req.url === '/v1/chat/completions') {
        const body = JSON.parse(raw.toString('utf8'));
        llmCalls.push(body);
        const sysAndUser = body.messages.map((m) => m.content).join('\n');

        // 判断是否为漫画分镜编剧请求
        if (sysAndUser.includes('panels') && sysAndUser.includes('dialogues')) {
          const comicPlan = {
            title: '天台爱心便当',
            sceneAnchor: 'school_rooftop, sunset, chain-link_fence',
            panels: [
              {
                title: '递出便当',
                shot: 'medium shot',
                aspect: 'portrait',
                scene: 'sunset, orange_sky, wind',
                characters: [
                  { name: '白银凛', prompt: 'blush, holding_bento, tsundere', center: { x: 0.35, y: 0.5 } },
                ],
                dialogues: [
                  { speaker: '白银凛', text: '才、才不是特意给你做的！', kind: 'shout', vertical: true },
                ],
              },
              {
                title: '打开便当盒',
                shot: 'close-up',
                aspect: 'landscape',
                scene: 'bento_box, omurice, heart_ketchup',
                characters: [],
                dialogues: [
                  { speaker: '旁白', text: '盒子里是画着爱心的蛋包饭。', kind: 'narration', vertical: true },
                ],
              },
            ],
          };
          if (sysAndUser.includes('她在雨中撑伞回眸')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      title: '雨夜撑伞回眸',
                      scene: '1girl, solo, rain, neon lights, wet street',
                      characters: [
                        {
                          name: '少女',
                          prompt: 'holding transparent umbrella, looking back, gentle smile',
                          center: { x: 0.42, y: 0.5 },
                        },
                      ],
                      negative: '',
                    }),
                  },
                  finish_reason: 'stop',
                },
              ],
            }),
          );
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              choices: [{ message: { content: JSON.stringify(comicPlan) }, finish_reason: 'stop' }],
            }),
          );
          return;
        }

        if (sysAndUser.includes('她在雨中撑伞回眸')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      title: '雨夜撑伞回眸',
                      scene: '1girl, solo, rain, neon lights, wet street',
                      characters: [
                        {
                          name: '少女',
                          prompt: 'holding transparent umbrella, looking back, gentle smile',
                          center: { x: 0.42, y: 0.5 },
                        },
                      ],
                      negative: '',
                    }),
                  },
                  finish_reason: 'stop',
                },
              ],
            }),
          );
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: { content: '1girl, rooftop, sunset, wind\nTITLE: 黄昏天台' },
                finish_reason: 'stop',
              },
            ],
          }),
        );
        return;
      }

      if (req.url === '/ai/generate-image-stream') {
        const parsed = parseIncomingMultipart(raw, req.headers['content-type']);
        naiV5Calls.push(parsed);
        const frame1 = encodeV5Frame({ event_type: 'intermediate', step_ix: 7, samp_ix: 0, image: SAMPLE_PNG });
        const frame2 = encodeV5Frame({ event_type: 'final', samp_ix: 0, image: SAMPLE_PNG });
        res.writeHead(200, { 'Content-Type': 'application/x-msgpack' });
        res.end(Buffer.concat([frame1, frame2]));
        return;
      }

      if (req.url === '/ai/generate-image') {
        naiLegacyCalls.push(JSON.parse(raw.toString('utf8')));
        const zip = new AdmZip();
        zip.addFile('image_0.png', SAMPLE_PNG);
        const buf = zip.toBuffer();
        res.writeHead(200, { 'Content-Type': 'application/zip' });
        res.end(buf);
        return;
      }

      res.writeHead(404);
      res.end('not found');
    });
  });

  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const mockPort = mockServer.address().port;
  const mockBase = `http://127.0.0.1:${mockPort}`;

  // 找一个空闲端口启动主服务进程（并在首次启动前预置一条未完成的 running 任务以测试队列崩溃恢复！）
  const preCrashJobs = {
    version: 1,
    items: [
      {
        id: 'crash-running-job-1',
        kind: 'generate',
        label: '文生图 / 图生图',
        status: 'running',
        stage: 'nai',
        message: '正在调用 NovelAI…',
        progress: 60,
        text: '上次崩溃前未完成的任务',
        createdAt: Date.now() - 10_000,
        startedAt: Date.now() - 8_000,
        finishedAt: 0,
      },
      {
        id: 'crash-queued-job-2',
        kind: 'generate',
        label: '文生图 / 图生图',
        status: 'queued',
        stage: 'queued',
        message: '排队中…',
        progress: 0,
        text: '上次排队的任务',
        createdAt: Date.now() - 5_000,
        startedAt: 0,
        finishedAt: 0,
      },
    ],
  };
  await fsp.writeFile(path.join(dataDir, 'jobs.json'), JSON.stringify(preCrashJobs, null, 2));

  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const appPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(appPort),
      DATA_DIR: dataDir,
      OUTPUTS_DIR: outputsDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const appBase = `http://127.0.0.1:${appPort}`;

  async function reqJson(method, urlPath, body) {
    const opts = { method, headers: { Accept: 'application/json' } };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const r = await fetch(`${appBase}${urlPath}`, opts);
    const json = await r.json().catch(() => null);
    return { status: r.status, body: json, headers: r.headers };
  }

  try {
    // 等待健康检查就绪
    let ready = false;
    for (let i = 0; i < 40; i += 1) {
      try {
        const h = await reqJson('GET', '/api/health');
        if (h.status === 200 && h.body?.storageReady) {
          ready = true;
          check(`v3.0 服务启动成功且版本号为 ${APP_VERSION}`, h.body.version === APP_VERSION, h.body.version);
          break;
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!ready) throw new Error('App failed to start in time');

    // 1. 验证持久化队列崩溃恢复
    const recoveredJobs = await reqJson('GET', '/api/jobs');
    const j1 = recoveredJobs.body?.jobs?.find((j) => j.id === 'crash-running-job-1');
    const j2 = recoveredJobs.body?.jobs?.find((j) => j.id === 'crash-queued-job-2');
    check(
      '持久化队列启动恢复：上次异常退出的 running 与 queued 任务安全标为 interrupted 且不私自重发扣费',
      j1?.status === 'interrupted' &&
        j1?.error?.code === 'QUEUE_INTERRUPTED' &&
        j2?.status === 'interrupted' &&
        naiV5Calls.length === 0,
      JSON.stringify({ j1, j2 }),
    );

    // 2. 验证模块化前端静态资源均可 200 访问
    const staticPaths = [
      '/',
      '/css/theme.css',
      '/css/layout.css',
      '/css/components.css',
      '/css/comic.css',
      '/js/main.js',
      '/js/api.js',
      '/js/image-prep.js',
      '/js/studio.js',
      '/js/characters.js',
      '/js/gallery.js',
      '/js/comic-studio.js',
      '/js/comic-composer.js',
    ];
    const staticResults = await Promise.all(staticPaths.map((p) => fetch(`${appBase}${p}`)));
    check(
      '全部 v3.0 模块化 CSS 与原生 ES Module 静态资源均可正常访问',
      staticResults.every((r) => r.status === 200),
      staticResults.map((r, i) => `${staticPaths[i]}:${r.status}`).join(', '),
    );

    const indexHtml = await (await fetch(`${appBase}/`)).text();
    const cssTexts = await Promise.all(
      ['/css/theme.css', '/css/layout.css', '/css/components.css', '/css/comic.css'].map(async (p) =>
        (await fetch(`${appBase}${p}`)).text(),
      ),
    );
    const themeCss = cssTexts[0];
    const nonThemeCss = cssTexts.slice(1).join('\n');
    const requiredDomIds = [
      'theme-switcher',
      'meta-color-scheme',
      'lb-grid',
      'lb-viewport',
      'lb-zoom-bar',
      'btn-lb-zoom-out',
      'btn-lb-zoom-reset',
      'btn-lb-zoom-in',
      'btn-lb-zoom-fit',
      'btn-lb-zoom-width',
      'btn-lb-zoom-actual',
      'btn-lb-toggle-inspector',
      'lb-natural-card',
      'lb-user-text',
      'btn-lb-copy-natural',
      'btn-lb-reuse-natural',
      'studio-hero-natural-card',
      'hero-natural-text',
    ];
    check(
      '前端 HTML 包含三主题切换器（羊皮纸/胡桃木/原版）、灯箱缩放控制栏与独立自然语言专栏',
      requiredDomIds.every((id) => indexHtml.includes(`id="${id}"`)) &&
        indexHtml.includes('data-theme-pick="parchment"') &&
        indexHtml.includes('data-theme-pick="walnut"') &&
        indexHtml.includes('data-theme-pick="classic"') &&
        indexHtml.includes('nai-atelier-theme'),
      requiredDomIds.filter((id) => !indexHtml.includes(`id="${id}"`)).join(', '),
    );
    check(
      '样式表完整定义羊皮纸（parchment）、烟熏黑胡桃（walnut）与经典原版（classic）三套主题且组件样式无硬编码旧色值',
      themeCss.includes('data-theme="parchment"') &&
        themeCss.includes('data-theme="walnut"') &&
        themeCss.includes('data-theme="classic"') &&
        !/#0d0d14|#181825|#13131d|#cba6f7|rgba\(\s*203\s*,\s*166\s*,\s*247/i.test(nonThemeCss),
    );
    const llmModelInputMatch = /<input[^>]*id="set-llm-model"[^>]*>/i.exec(indexHtml);
    const presetSplitIds = [
      'view-llm-settings',
      'view-nai-settings',
      'studio-nai-preset',
      'btn-expand-rail',
      'llm-model-picker',
      'llm-model-filter',
      'llm-model-list',
      'btn-update-llm-preset',
      'btn-rename-llm-preset',
      'set-nai-preset-select',
      'btn-update-nai-preset',
      'btn-rename-nai-preset',
      'set-nai-artist-prompt',
      'set-nai-base-positive',
      'set-nai-negative-prompt',
      'set-nai-quality-preset',
      'set-nai-uc-preset',
      'set-nai-model',
      'btn-save-llm-settings',
      'btn-save-nai-defaults',
      'btn-save-nai-api',
    ];
    check(
      'LLM 与 NAI 预设已拆分为独立 Bento 界面，移除原生 datalist 干扰并支持覆盖保存与画师串/质量词同屏编辑',
      presetSplitIds.every((id) => indexHtml.includes(`id="${id}"`)) &&
        indexHtml.includes('data-nav="llm-settings"') &&
        indexHtml.includes('data-nav="nai-settings"') &&
        indexHtml.includes('nai-command-bar') &&
        Boolean(llmModelInputMatch && !/\blist\s*=/i.test(llmModelInputMatch[0])),
      presetSplitIds.filter((id) => !indexHtml.includes(`id="${id}"`)).join(', '),
    );
    const capsRes = await reqJson('GET', '/api/nai/capabilities');
    const mainJsText = await (await fetch(`${appBase}/js/main.js`)).text();
    const studioJsText = await (await fetch(`${appBase}/js/studio.js`)).text();
    check(
      '前端正确归一化 /api/nai/capabilities 返回的对象型 qualityPresets 与 ucPresets，防止启动中断导致预设空白',
      capsRes.status === 200 &&
        Boolean(capsRes.body?.qualityPresets && typeof capsRes.body.qualityPresets === 'object') &&
        Boolean(capsRes.body?.ucPresets && typeof capsRes.body.ucPresets === 'object') &&
        mainJsText.includes('toRecordArray') &&
        studioJsText.includes('toList'),
    );

    // 配置假上游
    await reqJson('POST', '/api/config', {
      llm: {
        apiKey: 'mock-llm-key',
        baseUrl: `${mockBase}/v1`,
        model: 'mock-v3-planner',
      },
      novelai: {
        apiKey: 'pst-mock-nai-secret',
        baseUrl: mockBase,
        model: 'nai-diffusion-5-full',
      },
    });

    // 3. 验证外部 PNG 元数据解析器（官方 NovelAI Comment + A1111 parameters）
    const officialNaiPng = injectPngTextChunks(SAMPLE_PNG, [
      { keyword: 'Software', text: 'NovelAI' },
      {
        keyword: 'Comment',
        text: JSON.stringify({
          prompt: '1girl, silver_hair, rain',
          uc: 'lowres, bad_hands',
          steps: 28,
          scale: 5.5,
          sampler: 'k_euler_ancestral',
          noise_schedule: 'karras',
          seed: 987654,
          width: 832,
          height: 1216,
          v4_prompt: {
            caption: {
              base_caption: '1girl, silver_hair, rain',
              char_captions: [
                { char_caption: '1girl, silver_hair', centers: [{ x: 0.4, y: 0.5 }] },
              ],
            },
          },
        }),
      },
    ]);
    const inspectUnit = inspectPngGenerationInfo(officialNaiPng);
    check(
      'PNG 解析器可识别官方 NovelAI Comment 元数据与角色坐标',
      inspectUnit?.source === 'novelai' &&
        inspectUnit.seed === 987654 &&
        inspectUnit.characters?.length === 1 &&
        inspectUnit.characters[0].center.x === 0.4,
      JSON.stringify(inspectUnit),
    );

    const a1111Png = injectPngTextChunks(SAMPLE_PNG, [
      {
        keyword: 'parameters',
        text: 'masterpiece, 1girl, sunset\nNegative prompt: lowres, blurry\nSteps: 24, Sampler: k_euler, CFG scale: 6, Seed: 4242, Size: 1216x832, Model: nai-diffusion-5-full',
      },
    ]);
    const inspectHttp = await reqJson('POST', '/api/png/inspect', {
      imageBase64: `data:image/png;base64,${a1111Png.toString('base64')}`,
    });
    check(
      'POST /api/png/inspect 可解析 A1111 格式 PNG 元数据',
      inspectHttp.status === 200 &&
        inspectHttp.body?.info?.prompt === 'masterpiece, 1girl, sunset' &&
        inspectHttp.body?.info?.negativePrompt === 'lowres, blurry' &&
        inspectHttp.body?.info?.seed === 4242 &&
        inspectHttp.body?.info?.width === 1216,
      JSON.stringify(inspectHttp.body),
    );

    // 4. 参考图资产柜 + 双锚点角色库 CRUD & 导入导出 & 自动注入生图
    const charRefRes = await reqJson('POST', '/api/references', {
      name: '白银凛人设图',
      mode: 'character',
      preferSameOutfit: false,
      defaultStrength: 1.5,
      width: 832,
      height: 1216,
      imageBase64: SAMPLE_PNG_B64,
    });
    const outfitRefRes = await reqJson('POST', '/api/references', {
      name: '冬装水手服设定',
      mode: 'outfit',
      defaultStrength: 1.0,
      width: 832,
      height: 1216,
      imageBase64: SAMPLE_PNG_ALT_B64,
    });
    const charRefId = charRefRes.body?.item?.id;
    const outfitRefId = outfitRefRes.body?.item?.id;
    check(
      '精确参考资产柜上传成功并可通过 /reference-files 访问',
      charRefRes.status === 201 &&
        outfitRefRes.status === 201 &&
        (await fetch(`${appBase}${charRefRes.body.item.url}`)).status === 200,
    );

    const savedCharRes = await reqJson('POST', '/api/characters', {
      name: '白银凛',
      aliases: ['凛', '会长'],
      gender: '1girl',
      appearance: 'silver_hair, long_hair, red_eyes',
      negativeTags: 'glasses',
      referenceAssetId: charRefId,
      referenceStrength: 1.5,
      defaultCenter: { x: 0.35, y: 0.5 },
      outfits: [
        {
          name: '冬装校服',
          tags: 'serafuku, black_pleated_skirt, red_scarf',
          referenceAssetId: outfitRefId,
        },
        {
          name: '哥特晚礼服',
          tags: 'black_gothic_dress, lace_choker',
          referenceAssetId: '',
        },
      ],
    });
    const rinChar = savedCharRes.body?.character;
    const winterOutfit = rinChar?.outfits?.[0];
    const gothicOutfit = rinChar?.outfits?.[1];
    check(
      '双锚点角色档案保存成功（含固定外貌、多套换装及角色/服装双参考绑定）',
      savedCharRes.status === 200 &&
        rinChar?.name === '白银凛' &&
        rinChar?.referenceAssetId === charRefId &&
        winterOutfit?.referenceAssetId === outfitRefId,
      JSON.stringify(rinChar),
    );

    const exportedChars = await fetch(`${appBase}/api/characters/export`).then((r) => r.text());
    const importedChars = await reqJson('POST', '/api/characters/import', {
      text: JSON.stringify([{ name: '黑羽朔', gender: 'boy', appear: 'black_hair, blue_eyes' }]),
    });
    check(
      '角色库支持 JSON 导出与兼容格式导入',
      exportedChars.includes('白银凛') &&
        importedChars.status === 200 &&
        importedChars.body?.added === 1 &&
        importedChars.body?.characters?.length === 2,
    );

    // 5. 测试直出 Tag + 库内角色换装自动注入外貌与双精确参考图（V5 Multipart 二进制分片）
    const genWithChar = await reqJson('POST', '/api/generate', {
      text: 'rooftop, sunset, cherry_blossoms',
      skipLlm: true,
      characters: [
        {
          characterId: rinChar.id,
          outfitId: winterOutfit.id,
          prompt: 'smiling, waving_hand',
        },
      ],
    });
    const lastV5 = naiV5Calls.at(-1);
    const partNames = (lastV5?.parts || []).map((p) => p.name);
    const v5CharCap = lastV5?.requestJson?.parameters?.v4_prompt?.caption?.char_captions?.[0]?.char_caption || '';
    const v5RefModes = (lastV5?.requestJson?.parameters?.director_reference_descriptions || []).map(
      (d) => d.caption.base_caption,
    );

    check(
      '生图时自动融合角色库固定外貌 + 所选服装 Tags + 本次动作，并挂载角色与服装双参考二进制分片',
      genWithChar.status === 200 &&
        genWithChar.body?.result?.referenceCount === 2 &&
        v5CharCap.includes('silver_hair') &&
        v5CharCap.includes('serafuku') &&
        v5CharCap.includes('waving_hand') &&
        JSON.stringify(partNames) === JSON.stringify(['director_ref_0', 'director_ref_1', 'request']) &&
        JSON.stringify(v5RefModes) === JSON.stringify(['character', 'costume']),
      JSON.stringify({ partNames, v5CharCap, v5RefModes }),
    );

    // 6. V5 Full Medium 挂载精确参考图时明确报错拦截
    const medReject = await reqJson('POST', '/api/generate', {
      text: '1girl',
      skipLlm: true,
      references: [{ assetId: charRefId, mode: 'character' }],
      overrides: { model: 'nai-diffusion-5-full-medium' },
    });
    check(
      'V5 Full Medium 挂载 Precise Reference 时返回友好 400 错误而不静默吞图',
      medReject.status === 400 && medReject.body?.error?.code === 'NAI_REFERENCE_UNSUPPORTED_MODEL',
      JSON.stringify(medReject.body),
    );

    // 6.5 验证 Atelier 原生预设 + Prompt Skills + 工坊换装角色代词对齐（修复 Outfit #2 丢失与上下文失明）
    const layoutCssText = cssTexts[1];
    check(
      '前端工坊与 LLM 预设页均内置创作技能芯片与强制重编开关',
      indexHtml.includes('id="studio-skill-chips"') &&
        indexHtml.includes('id="settings-skill-chips"') &&
        indexHtml.includes('id="studio-force-new-variant"'),
    );
    check(
      '首页工坊舞台防重叠约束与可收起队列按钮已就位',
      layoutCssText.includes('.studio-stage-scroll > *') &&
        layoutCssText.includes('flex-shrink: 0') &&
        indexHtml.includes('id="studio-stage-hero"') &&
        indexHtml.includes('id="btn-toggle-queue"') &&
        indexHtml.includes('id="btn-expand-queue"') &&
        !indexHtml.includes('studio-rail-expand-row'),
    );
    const applyAtelierAuto = await reqJson('POST', '/api/prompt-presets/apply', {
      id: 'builtin-atelier-auto',
    });
    const genAtelierAligned = await reqJson('POST', '/api/generate', {
      text: '她在雨中撑伞回眸',
      skills: ['interaction', 'cinematic'],
      characters: [
        {
          characterId: rinChar.id,
          outfitId: gothicOutfit.id,
          prompt: 'white_gloves',
        },
      ],
      overrides: { width: 1216, height: 832 },
    });
    const alignedLlmSys =
      llmCalls.at(-1)?.messages?.find((m) => m.role === 'system')?.content || '';
    const alignedV5Req = naiV5Calls.at(-1)?.requestJson;
    const alignedCharCap =
      alignedV5Req?.parameters?.v4_prompt?.caption?.char_captions?.[0]?.char_caption || '';
    check(
      'LLM 收到 <atelier_context>（横幅画布 + 角色第2套换装 + 激活技能），且代词泛称「少女」自动归并回选定换装而不误挂第1套服装参考',
      applyAtelierAuto.status === 200 &&
        genAtelierAligned.status === 200 &&
        alignedLlmSys.includes('<atelier_context>') &&
        alignedLlmSys.includes('1216×832（横幅宽景画布）') &&
        alignedLlmSys.includes('角色标准名「白银凛」') &&
        alignedLlmSys.includes('black_gothic_dress') &&
        alignedLlmSys.includes('Interaction Skill') &&
        alignedLlmSys.includes('Cinematic Skill') &&
        alignedCharCap.includes('silver_hair') &&
        alignedCharCap.includes('black_gothic_dress') &&
        alignedCharCap.includes('white_gloves') &&
        alignedCharCap.includes('holding transparent umbrella') &&
        !alignedCharCap.includes('serafuku') &&
        genAtelierAligned.body?.result?.referenceCount === 1,
      JSON.stringify({
        refCount: genAtelierAligned.body?.result?.referenceCount,
        alignedCharCap,
      }),
    );

    // 7. V4.5 草稿生成 -> 灯箱一键原图转 Img2Img 升维至 V5 Full + 从历史作品一键转存参考柜
    const draftV45 = await reqJson('POST', '/api/generate', {
      text: '1girl, draft_pose, sword',
      skipLlm: true,
      overrides: { model: 'nai-diffusion-4-5-full' },
    });
    const draftId = draftV45.body?.result?.id;
    check('V4.5 草稿出图成功', draftV45.status === 200 && Boolean(draftId));

    const refFromHist = await reqJson('POST', '/api/references', {
      fromHistoryId: draftId,
      name: '草稿提取参考',
      mode: 'style',
    });
    check('画廊作品可一键转入精确参考资产柜', refFromHist.status === 201 && refFromHist.body?.item?.mode === 'style');

    const upgradedV5 = await reqJson('POST', `/api/history/${encodeURIComponent(draftId)}/rerender`, {
      model: 'nai-diffusion-5-full',
      prompt: '1.15::masterpiece::, 1girl, draft_pose, glowing_sword',
      characters: [{ name: '剑士', prompt: '1girl, glowing_sword', center: { x: 0.5, y: 0.5 } }],
      useSourceAsImg2Img: true,
      img2imgStrength: 0.52,
    });
    const i2iV5Call = naiV5Calls.at(-1);
    check(
      '灯箱一键原图转 Img2Img 升维 V5 Full：发送前置 image 二进制分片与 action: img2img',
      upgradedV5.status === 200 &&
        upgradedV5.body?.result?.action === 'img2img' &&
        upgradedV5.body?.result?.model === 'nai-diffusion-5-full' &&
        i2iV5Call?.parts?.[0]?.name === 'image' &&
        i2iV5Call?.requestJson?.action === 'img2img' &&
        i2iV5Call?.requestJson?.parameters?.strength === 0.52,
      JSON.stringify({ result: upgradedV5.body?.result, parts: i2iV5Call?.parts?.map((p) => p.name) }),
    );

    // 8. AI 分镜与三合一漫画工程全链路：AI 拆格 -> 微调气泡 -> 队列逐格出图 -> 合成成漫 PNG 归档
    const plannedComicRes = await reqJson('POST', '/api/comics/plan', {
      title: '放学后的天台便当',
      format: 'manga',
      panelCount: 2,
      castCharacterIds: [rinChar.id],
      synopsis: '天台上白银凛害羞地递出爱心蛋包饭便当。',
    });
    const comic = plannedComicRes.body?.comic;
    check(
      'AI 漫画分镜编剧：拆解分镜与独立竖排中文台词并设置黑白日漫右起阅读参数',
      plannedComicRes.status === 201 &&
        comic?.format === 'manga' &&
        comic?.readingDirection === 'rtl' &&
        comic?.panels?.length === 2 &&
        comic.panels[0].dialogues?.[0]?.vertical === true &&
        comic.panels[0].dialogues?.[0]?.text.includes('特意'),
      JSON.stringify(comic),
    );

    const panel0 = comic.panels[0];
    const patchedPanel = await reqJson(
      'PATCH',
      `/api/comics/${encodeURIComponent(comic.id)}/panels/${encodeURIComponent(panel0.id)}`,
      {
        viewport: { scale: 1.2, offsetX: -0.1, offsetY: 0.05 },
        dialogues: [
          {
            ...panel0.dialogues[0],
            x: 0.78,
            y: 0.22,
            tailX: 0.45,
            tailY: 0.48,
          },
        ],
      },
    );
    check(
      '分镜格画框裁切视口与竖排气泡尾巴坐标可精准更新持久化',
      patchedPanel.status === 200 &&
        patchedPanel.body?.panel?.viewport?.scale === 1.2 &&
        patchedPanel.body?.panel?.dialogues?.[0]?.x === 0.78,
    );

    const enqRes = await reqJson('POST', `/api/comics/${encodeURIComponent(comic.id)}/enqueue`, {
      onlyMissing: true,
      useReferences: true,
    });
    check('漫画缺图分镜批量排入持久化队列返回 202', enqRes.status === 202 && enqRes.body?.enqueuedCount === 2);

    // 等待队列完成 2 格漫画分镜生图
    for (let i = 0; i < 50; i += 1) {
      const jl = await reqJson('GET', '/api/jobs');
      const pending = (jl.body?.jobs || []).filter(
        (j) => j.comicId === comic.id && (j.status === 'queued' || j.status === 'running'),
      );
      if (pending.length === 0) break;
      await new Promise((r) => setTimeout(r, 80));
    }

    const renderedComic = (await reqJson('GET', `/api/comics/${encodeURIComponent(comic.id)}`)).body?.comic;
    const panelNaiPrompt = naiV5Calls.at(-2)?.requestJson?.input || '';
    check(
      '漫画分镜出图完成：自动回填候选图、注入黑白网点与 no text 防假字，且绝不混入中文台词',
      Boolean(renderedComic?.panels?.[0]?.selectedImageId) &&
        Boolean(renderedComic?.panels?.[1]?.selectedImageId) &&
        panelNaiPrompt.includes('monochrome') &&
        panelNaiPrompt.includes('no text') &&
        !panelNaiPrompt.includes('特意'),
      panelNaiPrompt,
    );

    const exportedManga = await reqJson('POST', `/api/comics/${encodeURIComponent(comic.id)}/export`, {
      imageBase64: `data:image/png;base64,${SAMPLE_PNG_B64}`,
      width: 1400,
      height: 1988,
    });
    check(
      'Canvas 拼版嵌字成品漫画 PNG 一键归档进资产画廊并关联漫画工程',
      exportedManga.status === 201 &&
        Boolean(exportedManga.body?.item?.id) &&
        exportedManga.body?.comic?.exportedImageIds?.includes(exportedManga.body.item.id),
      JSON.stringify(exportedManga.body),
    );

    // 9. 验证原图打包 ZIP 接口 (/api/history/archive)
    const zipRes = await fetch(`${appBase}/api/history/archive`);
    const zipBuf = Buffer.from(await zipRes.arrayBuffer());
    const archiveZip = new AdmZip(zipBuf);
    const pngEntries = archiveZip.getEntries().filter((e) => e.entryName.endsWith('.png'));
    check(
      'GET /api/history/archive 打包原图与配套元数据 ZIP 下载正常',
      zipRes.status === 200 &&
        zipRes.headers.get('content-type') === 'application/zip' &&
        pngEntries.length >= 5,
      `PNG entries: ${pngEntries.length}`,
    );
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => mockServer.close(resolve));
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}

async function main() {
  console.log('\n[nai-atelier v3.0 test suite]');
  runProtocolUnitTests();
  await runIntegrationTests();
  console.log(`\n${passed}/${passed + failed} 项通过`);
  if (failed > 0) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
