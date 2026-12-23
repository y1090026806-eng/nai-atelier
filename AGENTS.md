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
| `server.js` | Express 路由、生成编排、队列、配置、持久化、画册/回收站/记录、PNG 元数据、同步挂载 |
| `lib/nai/capabilities.js` | **模型能力表**：传输协议、端点、参数版本、角色数、模型锁定参数。**新增模型只改这里**，不要在别处硬编码 `model.startsWith(...)` |
| `lib/nai/compile.js` | 提示词编译（画师串 → LLM tags → base、角色提示词、去重） |
| `lib/nai/payload.js` | V5 / legacy 请求体 |
| `lib/nai/transport.js` | HTTP、multipart、流式消费、429/5xx 重试 |
| `lib/nai/v5-stream.js` | V5 流解析：4 字节长度 + MessagePack 帧 |
| `lib/nai/errors.js` | 错误分类与重试判定 |
| `lib/msgpack.js` | 零依赖 MessagePack 解码 |
| `lib/prompts/` | tags 工具、LLM 输出解析、预设 CRUD、五段式内置预设 |
| `lib/sync-merge.js` | 双实例同步的索引合并与墓碑 |
| `public/` | 原生前端：`index.html`、`app.js`、`style.css` |
| `scripts/` | `verify.js`、`test-nai.js`、`test-msgpack.js`、`sync-selftest.js`、`sync-e2e.js` |
| `data/` | 用户数据与配置（多数被 `.gitignore` 忽略，**不要提交**） |
| `outputs/` | 生成图片、画册目录、回收站、sidecar（被忽略，**不要提交**） |

要点：
- V5 走 `msgpack-stream` + `/ai/generate-image-stream` + multipart，`paramsVersion=4`，最多 10 个归一化坐标角色；V4/V4.5 走 `image` + `/ai/generate-image` + ZIP，`paramsVersion=3`，最多 6 个网格坐标角色。V5 Full Medium 锁定 14 步、`k_euler_ancestral`、`karras`。
- `buildChatMessages()` 末尾调用 `mergeSystemMessages()`：相邻 system 消息合并、以空行分段，兼容只接受单条 system 的端点。`buildFinalPrompt()` 顺序是 Artists → LLM Tags → Base。
- 队列当前在内存中，单并发，重启会丢；生成/重画都走同一个队列和记录逻辑。
- 生成后自动写 PNG 文本块（A1111 `parameters` + `NAI-Atelier` JSON）与同名 `.json` sidecar。
- 同步快照包含 history / records / albums / trash / prompts，不含 API Key 等敏感配置；`data/sync-state.json` 存 deviceId、排序时间与删除墓碑；每次同步前备份到 `data/backups/<时间戳>/`。**新增同步文件必须升 `SNAPSHOT_VERSION`、补 merge 规则和 `test:sync`**。

## 6. 当前版本内容（截至 2.0.1）

- **2.0.0**：V5 流式协议（中间帧进度）、角色提示词 + 坐标、结构化提示词 JSON（失败回退单行 tags）、提示词预设（内置 + 保存/导入/导出）、`ucPresetId`/`qualityPresetId`/透明背景/Variety Boost、错误分类与重试、诊断面板、V5 Full Medium、`lib/` 拆分。
- **2.0.1**：内置预设改为 LWB 场景 Agent 的五段 LLM 提示词结构（开场 / 材料与输出去向 / Tag 指南 / 场景规则 / 输出契约）。
  - `builtin-baseline-tags`：基础 Tags（对照基线）
  - `builtin-lwb-planner-v5`：LWB 分镜（V5·JSON）
  - `builtin-lwb-planner-v45`：LWB 分镜（V4.5·JSON）
  - `builtin-lwb-single-line`：LWB 单行（V5·纯 tags）
- 2.0.1 只改了后端/预设/文档；`public/index.html` 的缓存号仍是 `?v=2.0.0`、角标仍 `v2.0`，这是预期；改前端时再升缓存号。
- 诊断只保存元信息（模型、传输、耗时、错误码、压缩后的提示词警告），不保存 API Key。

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
