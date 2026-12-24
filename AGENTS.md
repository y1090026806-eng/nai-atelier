# NAI Atelier — Agent 交接入口

> 给 Google Antigravity / 后续 Coding Agent：**先读完本文件**，再读 `docs/ANTIGRAVITY-HANDOFF.md` 和 `docs/HANDOFF.md`。本文件是长期规则，交接快照在 `docs/ANTIGRAVITY-HANDOFF.md`。

## 1. 工作目录（先确认，别改错）

- 唯一主开发目录：**`D:\NAI-Atelier`**
- 本地地址：<http://127.0.0.1:3000>
- Git 远端：`https://github.com/y1090026806-eng/nai-atelier.git`（公开仓库），分支 `main`
- 接手时版本：`2.0.1`，最近代码提交 `20df24b`，标签 `v2.0.1` 已推送
- **不要**编辑 `D:\DSH工作区\NAI-LLM\repo`：那是镜像/旧克隆；`D:\DSH工作区\NAI-LLM\extract` 是参考资料。
- 旧路径 `Documents\deepseek-harness\default-workspace\nai-atelier` 已废弃。项目已迁到 D 盘，并保留桌面快捷方式 `NAI Atelier`。

你打开的工作区可能是 `D:\DSH工作区\NAI-LLM`；如果是，先把工作区切到 `D:\NAI-Atelier`，不要在外层目录开发。

## 2. 硬约束

1. **不要读取、打印或提交 `data/config.json` 中的真实 API Key**。需要配置结构时读 `server.js` 的 `DEFAULT_CONFIG` / `normalizeConfig()`，或 `docs/HANDOFF.md` 的字段说明。
2. **不要用真实 Key 跑自动化测试**（会消耗真实额度）。所有测试用临时目录和假上游，保持这种隔离。
3. **不要未经用户明确要求发起真实 NovelAI 请求**（消耗 Anlas），尤其是 Vibe 编码。
4. **不要删除用户数据**：`outputs/`（含 `outputs/albums/`、`outputs/.trash/`、同名 `.json` sidecar、`outputs/.incoming/`）、`data/history.json`、`records.json`、`albums.json`、`trash.json`、`prompts.json`、`sync-state.json`、`data/backups/`。`data/diagnostics.json` 是可清空的日志。
5. 应用只监听 `127.0.0.1`；仅同步服务额外监听 `0.0.0.0:3801` 且必须带口令，**不要把端口暴露公网**。
6. 项目无前端构建步骤，前端是原生 JS/CSS；不要引入 React/Vue 或新的打包链。
7. 用户使用中文、偏好直接动手实现（而非只给方案），也重视深色 Catppuccin / 磨砂玻璃 / 紧凑专业的视觉；保持现有风格，不要无故重做 UI。
8. 不要擅自扩大范围或重构无关模块；大功能先和用户确认清单与完成标准。

## 3. 启动与验证

```powershell
Set-Location 'D:\NAI-Atelier'
npm start
# 另一个终端：
(Invoke-RestMethod http://127.0.0.1:3000/api/health).version
npm test
```

- 交接时（2026-12-23）服务**未运行**；3000/3800/3801 无监听。
- 2026-12-23 基线：`npm run verify` **261/261**、`npm run test:sync` **10 + 32**、`npm run test:nai` **41/41**、`npm run test:msgpack` **48/48**；`npm test` 总计 **392 项全过**。
- 环境：Node v26.13.1 / npm 11.20.0（要求 Node >= 18.17）。
- 测试全部使用临时数据目录、假 LLM/NovelAI 上游，不读真实配置、不访问外网、不花钱。

## 4. 开工前检查

```powershell
Set-Location 'D:\NAI-Atelier'
git status --short
git log -1 --oneline
npm test
```

- 先看 `docs/ANTIGRAVITY-HANDOFF.md`（当前状态 + 常见坑），长期细节看 `docs/HANDOFF.md`。
- 未完成功能在 `docs/DRAW-BORROW-PLAN.md`，已加实施状态表。原计划行号基于 v1.9.1，2.0.0 已拆 `lib/`，**行号可能过时，先按符号搜索**。
- 服务端改动后要重启 `npm start`；前端改动刷新浏览器即可（`/api/*` 及静态文件均 `no-store`）。只有前端改动时才需要升 `index.html` 的缓存号。

## 5. 架构地图

| 位置 | 职责 |
| --- | --- |
| `server.js` | Express 模块化主入口（组装存储层、引擎、队列、路由与静态资源，~240 行） |
| `routes/api-*.js` | 路由层：`api-core.js`、`api-gallery.js`、`api-assets.js`、`api-comics.js` |
| `lib/engine.js` | LLM 标签/分镜编剧与 NovelAI 渲染编排引擎（文生图/图生图/角色库注入/分镜生图） |
| `lib/store/` | 持久化存储层：`config-store.js`、`gallery-store.js`、`assets-store.js`、`comics-store.js`、`job-queue.js`、`fs-utils.js` |
| `lib/nai/capabilities.js` | **模型能力表**：传输协议、端点、参数版本、角色数、模型锁定参数、Precise Reference / Img2Img 支持及 97 个 1MP 桶。**新增模型只改这里** |
| `lib/nai/reference.js` | V5 / V4.5 Precise Reference（`director_reference_*`）、Img2Img 与 V5 Multipart 二进制分片及 HMAC `cache_secret_key` |
| `lib/nai/compile.js` | 提示词编译（画师串 → LLM tags → base、角色提示词、去重） |
| `lib/nai/payload.js` | V5 / legacy 请求体 |
| `lib/nai/transport.js` | HTTP、多文件二进制 multipart、流式消费、429/5xx 重试 |
| `lib/nai/v5-stream.js` | V5 流解析：4 字节长度 + MessagePack 帧 |
| `lib/nai/errors.js` | 错误分类与重试判定 |
| `lib/png-metadata.js` | PNG `tEXt`/`iTXt`/`zTXt` 元数据内嵌与外部 PNG 参数解析器（NAI / A1111 / Atelier） |
| `lib/msgpack.js` | 零依赖 MessagePack 解码 |
| `lib/prompts/` | tags 工具、LLM 输出解析、漫画分镜编剧提示词 `comic-planner.js`、预设 CRUD、内置预设 |
| `lib/sync-merge.js` | 双实例同步的索引合并与墓碑 |
| `public/` | 零构建模块化原生前端：`index.html`、`css/{theme,layout,components,comic}.css`、`js/{main,api,image-prep,studio,characters,gallery,comic-studio,comic-composer}.js` |
| `scripts/` | `verify.js`、`test-v3.js`、`test-nai.js`、`test-msgpack.js`、`sync-selftest.js`、`sync-e2e.js` |
| `data/` | 用户数据与配置（多数被 `.gitignore` 忽略，**不要提交**） |
| `outputs/` | 生成图片、画册目录、回收站、sidecar（被忽略，**不要提交**） |

要点：
- V5 走 `msgpack-stream` + `/ai/generate-image-stream` + multipart（图片字段在 V5 multipart 中必须拆为前置二进制 form part + HMAC `cache_secret_key`），`paramsVersion=4`，最多 10 个归一化坐标角色；V4/V4.5 走 `image` + `/ai/generate-image` + ZIP，`paramsVersion=3`，最多 6 个网格坐标角色。V5 Full Medium 锁定 14 步、`k_euler_ancestral`、`karras` 且禁用 Precise Reference。
- `buildChatMessages()` 末尾调用 `mergeSystemMessages()`：相邻 system 消息合并、以空行分段，兼容只接受单条 system 的端点。
- 队列持久化在 `data/jobs.json`（单并发），服务重启时自动将未完的 `running` / `queued` 标记为 `interrupted`，绝不私自重发扣费请求。
- 生成后自动写 PNG 文本块（A1111 `parameters` + `NAI-Atelier` JSON）与同名 `.json` sidecar。
- 同步快照包含 history / records / albums / trash / prompts，不含 API Key 等敏感配置；`data/sync-state.json` 存 deviceId、排序时间与删除墓碑；每次同步前备份到 `data/backups/<时间戳>/`。**新增同步文件必须升 `SNAPSHOT_VERSION`、补 merge 规则和 `test:sync`**。

## 6. 当前版本内容（截至 3.1.0）

- **2.0.0 – 2.0.1**：V5 流式协议、角色提示词 + 坐标、结构化提示词 JSON、五段式内置预设、错误分类与重试、诊断面板（旧版备份于 `backup/v2.0-dsh` 分支）。
- **3.0.0（全新模块化重塑）**：
  - **V5 / V4.5 Precise Reference & Image2Image**：支持 `character`、`style`、`character&style` 与 V5 专属 `outfit`（服装参考）+ 原服装保留开关；浏览器 `<canvas>` 自动按 V5 97 个 1MP 标准桶裁切或 V4.5 信箱补黑边；支持外部 PNG 拖放解析元数据及灯箱一键「V4.5 草稿原图转 Img2Img 升维 V5 Full」。
  - **双锚点角色设定库与参考图资产柜**：`data/characters.json` + `data/references/`，支持多套换装 Outfits 与角色/服装双参考绑定及 JSON 导入导出。
  - **AI 分镜台与三合一漫画气泡排版室**：`data/comics.json`，支持手机竖屏彩漫（条漫）、四格小剧场、黑白日漫分格页与自由分镜；生图自动注入 `no text` 防假字，`<canvas>` 排版室支持画格平移缩放与 4 种气泡（含中日传统竖排文字与可拖拽尾巴）一键导出高清成漫 PNG 或存入画廊。
  - **持久化队列与原图打包**：`data/jobs.json` 崩溃安全恢复 + `/api/history/archive` 原图 ZIP 下载；`npm test` 共 **428 项全过**。
- **3.0.1（实测体验与预设工作台升级）**：
  - **灯箱放大与条漫阅读**：支持光标无级滚轮缩放、拖拽平移、长条漫铺宽置顶阅读、1:1 原大与「全宽」收起右侧栏。
  - **独立自然语言专栏**：灯箱、画廊卡片、创作记录与工坊舞台均独立展示用户输入自然语言原词（一键复制与回填）。
  - **三套主题与 Bento 预设分屏**：柔和羊皮纸（日）/ 烟熏黑胡桃（夜）/ 经典 Catppuccin 原版切换（首屏零闪烁）；修复 `/api/nai/capabilities` 对象型预设归一化；「LLM 预设」与「NAI 预设」拆分为独立 Bento 工作台（无干扰模型选择面板、稳定 `preset.id` 覆盖保存、画师串与质量词同屏管理）；`npm test` 共 **432 项全过**。
- **3.1.0（Atelier 原生提示词适配与首页工坊精修）**：
  - **V5/V4.5 提示词与技能系统**：内置 5 套去 RP 化的 Atelier 原生视觉导演预设与 `<atelier_context>` 运行时上下文感知；新增按需创作技能芯片栏（多人互动 / 光影电影感 / 定妆立绘 / NSFW 特化）与强制重编开关。
  - **首页工坊布局精修**：修复滚动 Flex 容器压缩导致的舞台与自然语言栏重叠遮挡；重整为等高舞台、浮动参数/队列切换胶囊、可收起右侧队列舱、单行横向自然语言字幕条与单行紧凑底部输入舱；`npm test` 共 **442 项全过**。

## 7. 尚未完成的路线

详见 `docs/DRAW-BORROW-PLAN.md` 顶部状态表，摘要：

- **P1-1 Vibe 氛围转移**：`POST /api/nai/encode-vibe`，编码缓存 key 为 `模型@info`，仅 V4/V4.5，强度 0–1，缓存到 `data/vibes/`，V5 隐藏；编码消耗 Anlas，必须缓存。
- **P1-2 角色库**：`data/characters.json`，轻量 CRUD + LWB v4 JSON 导入导出；第一版不参与同步。
- **P1-3 分镜**：一段描述 → 1–4 张，同一 `recordId`，portrait `832×1216` / landscape `1216×832`。
- **P1-4 队列持久化**：`data/jobs.json`，启动时 `running` → `interrupted`，先落盘图片再标记成功。
- **P2-1 图库性能**：分页/懒加载/缩略图。
- P0-1/P0-2/P0-3/P0-4/P1-5/P2-2 已在 2.0.0 完成。

实现前先确认用户要做哪项，不要一次全上；每项都要补 `verify`/对应测试并更新文档。

## 8. 提交与版本

- 只提交代码/文档，**不提交** `data/` 用户数据与 `outputs/`。
- 发版要同步：`package.json` 版本、`package-lock.json` 根版本、`server.js` 的 `APP_VERSION`、`public/index.html` 的角标与 `?v=`（仅前端有改动时缓存号必须升）、`README.md` 顶部的版本与版本历史、`docs/HANDOFF.md`。
- 提交信息沿用现有中文短句格式（如 `2.0.1: 内置提示词预设改为 LWB 场景 Agent 的五段 LLM 提示词结构`）。
- 推送到 `origin main`；发版打 `vX.Y.Z` 标签并推送。
- 提交前至少跑 `npm test`（或至少 `npm run verify` + 本次改动相关测试）。

## 9. 交接资料

- `docs/ANTIGRAVITY-HANDOFF.md`：**当前交接快照**（2026-12-23），含启动、验证记录、常见坑、路线、改动清单。
- `docs/HANDOFF.md`：长期主交接文档（功能/API/数据格式/验证细节）。
- `docs/DRAW-BORROW-PLAN.md`：从 LittleWhiteBox 借鉴的绘图优化计划 + 实施状态。
- `README.md`：用户向说明与 API 文档。
- 工作区外层 `D:\DSH工作区\NAI-LLM\NAI-Atelier-HANDOFF.md`：只做入口指针，最终以本目录文档为准。
