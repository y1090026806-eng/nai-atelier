# NAI Atelier → Google Antigravity 交接快照

- 更新日期：**2026-12-24**
- 项目：**NAI Atelier v3.0.0**（v2.0 封存备份分支 `backup/v2.0-dsh` @ `b4d840a`）
- 主目录：**`D:\NAI-Atelier`**
- 本地页面：**<http://127.0.0.1:3000>**
- 远端：<https://github.com/y1090026806-eng/nai-atelier.git>

> 先读项目根 `AGENTS.md`（Antigravity 会自动读取工作区/父目录的 `AGENTS.md`）。本快照记录“交接这一刻的真实状态”；长期功能与 API 细节看 `docs/HANDOFF.md`。

---

## 1. 30 秒上手

```powershell
Set-Location 'D:\NAI-Atelier'
git status --short          # 交接时只有本次文档改动；确认没有用户数据改动
npm test                    # 392 项，约一分钟，全部使用临时目录 + 假上游
npm start                   # 或双击 start-nai-atelier.bat / 桌面快捷方式 NAI Atelier
# 另开终端：
Invoke-RestMethod http://127.0.0.1:3000/api/health
```

注意：**交接时服务是停止的**，`http://127.0.0.1:3000` 当前打不开不是故障。启动后应看到 `"version":"2.0.1"`。

不要用真实 API Key 跑自动化测试，也不要未经用户要求发起真实 NovelAI 请求（会消耗额度/Anlas）。

## 2. 仓库与路径核对

| 项 | 值 |
| --- | --- |
| 主开发目录 | `D:\NAI-Atelier` |
| 镜像/旧克隆 | `D:\DSH工作区\NAI-LLM\repo`（**不要在这里开发**） |
| 参考资料 | `D:\DSH工作区\NAI-LLM\extract`（LWB 源码、旧副本、优化计划） |
| 旧路径 | `C:\Users\<用户名>\Documents\deepseek-harness\default-workspace\nai-atelier`（已废弃） |
| 启动脚本 | `D:\NAI-Atelier\start-nai-atelier.bat` |
| 桌面快捷方式 | `%USERPROFILE%\Desktop\NAI Atelier.lnk` |
| 运行环境 | Node v26.13.1 / npm 11.20.0（package 要求 Node >= 18.17） |
| 本地服务 | 应用 `127.0.0.1:3000`；同步 `0.0.0.0:3801`（需口令） |

如果 Antigravity 打开的是外层工作区 `D:\DSH工作区\NAI-LLM`，外层也有 `AGENTS.md` 指针；请把主工作区切到 `D:\NAI-Atelier`。

## 3. 验证记录（v3.0.0 · 2026-12-24）

- 在 `D:\NAI-Atelier` 执行 `npm test`：**428/428 全绿**
  - `npm run verify`：**269/269**
  - `npm run test:sync`：**10/10**（单测）+ **32/32**（双实例端到端）
  - `npm run test:nai`：**42/42**
  - `npm run test:msgpack`：**48/48**
  - `npm run test:v3`：**27/27**（Precise Reference V5/V4.5、Multipart 二进制图片分片、Img2Img、PNG 解析、双锚点角色库与参考资产柜、AI 漫画分镜编剧与成漫归档、持久化队列崩溃恢复、原图 ZIP 归档）
- 全程使用临时目录与假上游，未读取 `data/config.json` 真实密钥，未发起真实 LLM / NovelAI 请求，原有 45 张用户作品与索引 100% 完好无损。

## 4. 当前版本做了什么

### 2.0.0（绘图内核重做）

- **V5 流式协议**：`/ai/generate-image-stream` + multipart + MessagePack，4 字节长度帧，边收边解析，中间帧 `samp_ix !== 0` 用于进度预览。
- **角色提示词与坐标**：V5 最多 10 个角色、归一化坐标；V4/V4.5 最多 6 个、网格坐标。双人以上不再靠单行 tags 混写。
- **结构化提示词**：LLM 返回 `scene + characters[] + negative` JSON；失败自动回退单行 tags。
- **提示词预设**：内置 + 用户保存/导入/导出；`ucPresetId`、`qualityPresetId`、透明背景、Variety Boost，模型能力表控制。
- **错误分类与重试**：429 最多重试 2 次（线性退避 1.5s/3s），5xx 重试 1 次（2s）；401/402/403 不重试；超时/网络错误标记为未知，不自动重试。
- **诊断面板**：最近请求的元信息（模型、传输、耗时、错误码、压缩后的提示词警告），不保存 API Key。
- **V5 Full Medium**：锁定 14 步、`k_euler_ancestral`、`karras`。
- **代码拆分**：`lib/nai/`（能力表、编译、请求体、传输、流解析、错误）、`lib/msgpack.js`、`lib/prompts/`、`lib/sync-merge.js`。

### 2.0.1（内置预设结构对齐 LWB）

- `lib/prompts/builtin-presets.js` 重写为五段式 LLM 提示词块：开场 / 材料与输出去向 / Tag 指南 / 场景规则 / 输出契约。
- 4 个只读内置预设（用户可“另存为”再改）：

| id | 名称 | 输出 |
| --- | --- | --- |
| `builtin-baseline-tags` | 基础 Tags（对照基线） | 纯 tags |
| `builtin-lwb-planner-v5` | LWB 分镜（V5·JSON） | 结构化 JSON |
| `builtin-lwb-planner-v45` | LWB 分镜（V4.5·JSON） | 结构化 JSON |
| `builtin-lwb-single-line` | LWB 单行（V5·纯 tags） | 纯 tags |

- `server.js` 新增 `mergeSystemMessages()`：合并相邻 system 消息、保留空行分段，兼容只接受单条 system 的端点。
- 本次只改后端/预设/文档，前端未改：`public/index.html` 缓存号仍是 `?v=2.0.0`、角标仍 `v2.0`，不要误以为漏改。

## 5. 架构速查

```text
D:\NAI-Atelier\
├─ server.js                  Express 入口、路由、生成编排、队列、持久化、元数据
├─ lib/
│  ├─ msgpack.js              零依赖 MessagePack 解码
│  ├─ sync-merge.js           双实例同步合并 + 墓碑
│  ├─ nai/
│  │  ├─ capabilities.js      模型能力表（新增模型只改这里）
│  │  ├─ compile.js           提示词编译 / 角色提示词 / 去重
│  │  ├─ payload.js           V5 / legacy 请求体
│  │  ├─ transport.js         HTTP、multipart、流消费、重试
│  │  ├─ v5-stream.js         V5 帧解析
│  │  └─ errors.js            错误分类 + 重试策略
│  └─ prompts/                tags、解析、预设、内置预设
├─ public/                    原生前端（index.html / app.js / style.css）
├─ scripts/                   verify、test-nai、test-msgpack、同步测试
├─ data/                      用户配置与索引（除 .gitkeep 外基本被忽略）
└─ outputs/                   生成图片 / 画册 / 回收站 / sidecar（被忽略）
```

关键入口与函数：

- `server.js`：`buildChatMessages()`（末尾调用 `mergeSystemMessages()`）、`buildFinalPrompt()`（Artists → Tags → Base）、`createJob()`、`requestImage()`、`queueWrite()` / `atomicWriteJson()`、`/api/prompt-presets/*`。
- `lib/nai/capabilities.js`：协议、端点、参数版本、角色上限、模型锁定参数的唯一来源。**新增模型只改这里**。
- 内置预设每次启动从代码读取，只读（`builtin-*` 不能删除/覆盖）；用户预设存 `llm.promptPresets`，通过“另存为”生成。
- 队列在 `server.js` 内存中，单并发，重启丢失（P1-4 尚未做）。
- 生成成功：先写图片/记录，再回填 job 状态；PNG 文本块（A1111 `parameters` + `NAI-Atelier` JSON）与同名 `.json` sidecar 自动生成。

## 6. 不能踩的坑

1. **别读/打印 `data/config.json`**：真实 API Key 在里面。需要配置结构看 `server.js` 的 `DEFAULT_CONFIG` / `normalizeConfig()`。
2. **别提交数据**：`data/*.json`、`outputs/*` 被 `.gitignore` 忽略；不要 `git add -f`。用户生成图片、记录、画册、回收站、备份必须保留。
3. **测试不碰真实服务**：`npm test` 是隔离的；不要改成读真实配置或真实上游。
4. **V5 协议修改先跑 `test:msgpack` 和 `test:nai`**；改模型参数先看 `capabilities.js`，不要在路由里散落 `model.startsWith(...)`。
5. **提示词预设**：内置是只读的，用户通过“另存为”改；不要把 builtin 写回用户配置，也不要破坏导入导出格式。
6. **system 消息兼容**：`mergeSystemMessages()` 是给只接受单条 system 的端点用的；改 prompt 编排时保留它。
7. **前端缓存**：`public` 由服务端以 `no-store` 返回；只有前端有改动才升 `index.html` 的 `?v=`。2.0.1 后端-only，未升。
8. **同步 schema**：新增同步文件必须升 `SNAPSHOT_VERSION`、补 `merge` 规则、更 `test:sync`，否则双机同步会丢数据。
9. **同步监听**：`0.0.0.0:3801` 只在配置口令后启用；不要改回无口令/公网暴露。
10. **计划里的行号过时**：`docs/DRAW-BORROW-PLAN.md` 写于 v1.9.1；2.0.0 已拆 `lib/`，先搜索符号再改。

## 7. 未完成路线（按用户确认后再做）

完整说明见 `docs/DRAW-BORROW-PLAN.md` 顶部状态表。

| 项 | 状态 | 要点 |
| --- | --- | --- |
| P0-1 V5 协议 | ✅ 2.0.0 | 流式、中间帧、multipart |
| P0-2 结构化提示词 | ✅ 2.0.0 | `scene + characters[]`，回退 tags |
| P0-3 角色提示词 + 坐标 | ✅ 2.0.0 | V5 归一化 / V4 网格 |
| P0-4 错误分类 + 重试 | ✅ 2.0.0 | 429/5xx，其余不重试 |
| P1-5 请求诊断 | ✅ 2.0.0 | 元信息，不含 Key |
| P2-2 `lib/` 拆分 | ✅ 2.0.0 | 能力表 / 编译 / 请求体 / 传输 / 流解析 |
| P1-1 Vibe 氛围转移 | ❌ 未做 | `/api/nai/encode-vibe`，编码缓存 key=模型@info，仅 V4/V4.5，强度 0–1，缓存 `data/vibes/`；V5 隐藏；编码消耗 Anlas 必须缓存 |
| P1-2 角色库 | ❌ 未做 | `data/characters.json`，轻量 CRUD + LWB v4 JSON 导入导出；第一版不参与同步 |
| P1-3 分镜 | ❌ 未做 | 1–4 张，同 `recordId`，portrait 832×1216 / landscape 1216×832 |
| P1-4 队列持久化 | ❌ 未做 | `data/jobs.json`，启动时 `running` → `interrupted`，图片先落盘再标成功 |
| P2-1 图库性能 | ❌ 未做 | 分页 / 懒加载 / 缩略图 |

建议下一步：先问用户选哪一项；如果要做，先补验收测试（`verify` / `test:nai` / `test:sync` 按需），再实现。

## 8. 发布流程

1. 更新 `package.json` 版本、`package-lock.json` 根版本、`server.js` 的 `APP_VERSION`。
2. 前端有改动时更新 `public/index.html` 角标与 `?v=`。
3. 更新 `README.md`（顶部当前版本 + 版本历史表）和 `docs/HANDOFF.md`。
4. 跑 `npm test`；`git status` 确认没有数据/输出；提交。
5. 推送 `origin main`，需要时打 `vX.Y.Z` 标签并推送。
6. 若 `D:\DSH工作区\NAI-LLM\repo` 镜像还要用，在镜像里 `git pull`；但不要在那里开发。

## 9. 本次交接改动清单

- 新增 `AGENTS.md`：Antigravity / 任意 Agent 的入口与硬约束。
- 新增 `docs/ANTIGRAVITY-HANDOFF.md`：本文件（当前快照）。
- 新增 `docs/DRAW-BORROW-PLAN.md`：原 `extract/DRAW-BORROW-PLAN.md` 的归档副本，并加实施状态说明。
- 更新 `docs/HANDOFF.md`：版本、测试计数、2.0.1 说明、当前状态、阅读顺序。
- 更新 `README.md`：当前版本与版本历史补 2.0.1，测试数更新为 261/41/48/10+32。
- 更新工作区 `D:\DSH工作区\NAI-LLM\NAI-Atelier-HANDOFF.md`：指向新入口与 2.0.1 状态。
- 工作区根新增 `D:\DSH工作区\NAI-LLM\AGENTS.md`：若在外层目录打开，指引到 `D:\NAI-Atelier`。
- 无业务代码改动；无真实 API 调用；无用户数据改动。
