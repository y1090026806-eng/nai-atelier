# 绘图模块：借鉴清单与优化工作文档

> **归档副本（2026-12-23）**：原始对照基于 NAI Atelier **v1.9.1**；v2.0.0 已将绘图内核拆到 `lib/nai/`，文中 `server.js:xxxx` 等行号多数已过时，改动前请按函数/符号搜索。  
> **当前实施状态**：P0-1（V5 协议）、P0-2（结构化提示词）、P0-3（角色提示词 + 坐标）、P0-4（错误分类 + 重试）、P1-5（请求诊断）、P2-2（模块拆分）已在 **2.0.0** 完成；内置预设五段结构已在 **2.0.1** 完成。**未完成：P1-1 Vibe、P1-2 角色库、P1-3 分镜、P1-4 队列持久化、P2-1 图库性能**。  
> 交接入口见项目根 `AGENTS.md` 和 `docs/ANTIGRAVITY-HANDOFF.md`。

- 对照项目：**NAI Atelier**（本仓库，v1.9.1）× [LittleWhiteBox](https://github.com/RT15548/LittleWhiteBox)（v3.2.9，SillyTavern 扩展）
- 范围：只讨论**绘图/生图**链路，不涉及 LWB 的剧情记忆、变量、TTS、电子书等模块
- 结论日期：2026-11-27
- 阅读方式：第 0 节看结论，第 3 节看每项怎么做，第 6 节看排期

---

## 0. 结论摘要（TL;DR）

LWB 在"**生成侧**"（协议、角色一致性、风格控制、批量规划、失败恢复）比我们成熟一个量级；我们在"**资产侧**"（画册、回收站、创作记录、PNG 元数据、双机同步）反而领先，这部分不要照搬 LWB。

最值得做的 10 件事，按投入产出比排序：

| # | 事项 | 优先级 | 工作量 | 收益 |
|---|------|--------|--------|------|
| 1 | 改用正确的 V5 协议（stream + msgpack + multipart + `ucPresetId`/`qualityPresetId`） | P0 | 3–4 人日 | V5 才真正可用；顺带拿到中间帧进度 |
| 2 | 提示词结构升级：一行 tags → `scene + characters[]` 结构化契约 | P0 | 3 人日 | 角色不串、可局部修正、为多角色打地基 |
| 3 | 角色提示词 + 坐标（`characterPrompts` / `char_captions` / `centers`） | P0 | 4–5 人日 | 双人以上画面的最大质量短板 |
| 4 | 错误分类 + 429/5xx 重试退避 | P0 | 1.5 人日 | 少一半"莫名其妙的失败" |
| 5 | 请求诊断面板（可复现的 payload / 耗时 / seed / request id） | P1 | 1.5 人日 | 排障从猜变成看 |
| 6 | 角色库（轻量：CRUD + 导入导出 + 多套服装） | P1 | 4 人日 | 同一角色跨图稳定 |
| 7 | Vibe 氛围转移（编码缓存 + 参考强度） | P1 | 3 人日 | 风格迁移，当前完全没有 |
| 8 | 一段描述 → N 张分镜（场景规划简化版） | P1 | 5 人日 | 从"单图工具"变"分镜工具" |
| 9 | 队列持久化 + 重启恢复 | P1 | 2 人日 | 关页面/重启不丢任务 |
| 10 | 图库性能（分页/懒加载/缩略图/ZIP 导出） | P2 | 3–4 人日 | 200 张全尺寸 PNG 的卡顿 |

不建议做：多后端抽象（SD/ComfyUI）、聊天楼层插图、世界书、IndexedDB 主存储、自动学习角色。理由见第 4 节。

---

## 1. 两个项目的定位差异（决定"能借什么"）

| 维度 | NAI Atelier | LittleWhiteBox |
|------|-------------|----------------|
| 形态 | 独立本地 Web 应用（Express + 原生前端，零构建、4 个依赖） | SillyTavern 扩展（ESM + Vite + iframe + 独立 server-plugin） |
| 输入源 | 用户手写的一段画面描述 | 聊天正文 + 世界书 + 角色卡 + 手动指令 |
| 输出 | 存进自己的画册/历史，可同步到另一台设备 | 插回聊天楼层，同时存服务器图库 |
| 强项 | 数据资产：画册、回收站、记录多版本、PNG 元数据、LAN 同步 | 生成智能：场景规划、角色库、Vibe、多模型、批量与恢复 |
| 约束 | 单人单机、零构建、依赖越少越好、不能读用户 Key 日志 | 可引入大依赖、组件化、后台独立进程 |

**直接后果**：

1. LWB 的"聊天上下文"能力（楼层、世界书、自动学角色）对我们**不可移植**，但可以改造成"手写描述/画册上下文"。
2. LWB 的协议层、提示词层、错误处理层是**纯逻辑**，与 SillyTavern 解耦，可以整段借鉴。
3. 我们已有的数据层不要推倒重来；新增能力要"挂"在现有 records/albums/sync 之上。

---

## 2. 能力对照表

| 能力 | NAI Atelier 现状 | LWB 做法 | 建议 |
|------|------------------|----------|------|
| V5 请求 | 仍打旧端点 `/ai/generate-image`，只加 `params_version:4`；无 `ucPresetId`/`qualityPresetId` | `/ai/generate-image-stream` + multipart + msgpack 帧；完整 V5 参数 | **换协议**（P0-1） |
| V5 Medium | 模型列表没有该型号 | `nai-diffusion-5-full-medium`，steps 锁 14、采样器锁 Euler Ancestral | 补型号 + 能力表 |
| 角色一致性 | 无 `characterPrompts`，`char_captions: []` | 角色库 + 每角色 prompt/uc/center | **做**（P0-3） |
| 结构化提示词 | LLM 只输出一行 tags | JSON Schema 工具调用，scene + characters | **做**（P0-2） |
| 风格迁移 | 无 | Vibe 编码/缓存/多参考/强度 | 做（P1-1） |
| 批量/分镜 | 一次一张，一图一 job | 一次规划 N 张，队列执行，插图定位 | 做简化版（P1-3） |
| 角色库 | 无 | 分组、别名、多形态、服装、锁、导入导出 | 做轻量版（P1-2） |
| 失败重试 | 无重试，只有状态码文案 | 429 两次退避、5xx 一次重试、错误分类 | **做**（P0-4） |
| 任务恢复 | 内存队列，重启即丢 | server-plugin 后台任务 + 前端恢复记录 | 做队列持久化（P1-4） |
| 请求可观测 | 只有 SSE 阶段文案 | 最近请求记录、错误分类、诊断 | 做（P1-5） |
| 图库性能 | 200 条全尺寸 PNG 直出，`loading=lazy` | IndexedDB 预览缓存 + 服务端自动保存 + 压缩 + 分页 | 部分借（P2-1） |
| 导出 | 元数据归档（JSON） | 图库 ZIP 批量导出 | 低成本补 ZIP（P2-1） |
| 多后端 | 仅 NovelAI | NAI/SD/ComfyUI/Gemini/GPT | 暂不做（P2-3） |
| 画册/回收站/同步 | 完整 | 依赖 ST 与服务器目录 | **我们领先，不借** |

---

## 3. 借鉴项详述

### P0-1 改用正确的 V5 协议

**现状**

`server.js:879 buildNaiPayload` 对所有模型走同一个端点：

- 端点：`buildNaiEndpoint()` 固定 `/ai/generate-image`（`server.js:873`）
- 请求体：`{ input, model, action:'generate', parameters:{...} }`，V5 只是 `params_version: 4`
- `ucPreset: 0`（数字）、`qualityToggle: true`（布尔）、`char_captions: []`
- 响应按 ZIP 解析（`extractImageFromNaiResponse`，`server.js:1020`）

V5 在 NAI 侧换了传输：**新的 stream 端点 + multipart + MessagePack 帧**，旧的 JSON/ZIP 路径不能正确承载 V5 的新参数（`ucPresetId`/`qualityPresetId`/`use_coords`）。

**LWB 做法**（可逐行对照）

- `modules/draw/providers/novelai/novel-model-capabilities.js`：模型 → `transport` 能力表；`V5_FULL / V5_FULL_MEDIUM / V5_CURATED` 三个 id，V5 为 `transport:'msgpack-stream'`、`maxCharactersPerImage:10`、`centerMode:'normalized'`
- `modules/draw/providers/novelai/novel-v5-request.js`：完整 V5 请求体（见下方样例）
- `modules/draw/server/transport.js` 与浏览器侧 `novel-v5-stream.js`：`POST /ai/generate-image-stream`，**multipart/form-data，字段名 `request`，filename 用 blob**；响应是「4 字节大端长度 + MessagePack 帧」序列；事件 `event_type` 为 `intermediate/final/error`，`final.image` 是 PNG bytes，`samp_ix` 必须为 0；单帧上限 64 MiB、总量 128 MiB
- `novel-request-config.js`：端点按 transport 解析，兼容用户填了带 `/ai/generate-image` 的 Base URL

**V5 请求体（照抄即可，字段顺序无所谓）**

```json
{
  "input": "<scene + 质量词>",
  "model": "nai-diffusion-5-full",
  "action": "generate",
  "use_new_shared_trial": true,
  "parameters": {
    "params_version": 4,
    "width": 832, "height": 1216,
    "scale": 7, "sampler": "k_euler_ancestral", "noise_schedule": "karras",
    "steps": 23, "n_samples": 1, "seed": 123456789,
    "ucPresetId": "heavy",
    "qualityPresetId": "standard",
    "use_coords": true,
    "legacy": false, "legacy_uc": false, "legacy_v3_extend": false,
    "dynamic_thresholding": false, "autoSmea": false,
    "cfg_rescale": 0, "controlnet_strength": 1,
    "add_original_image": true, "inpaintImg2ImgStrength": 1,
    "normalize_reference_strength_multiple": true,
    "straight_alpha": true,
    "prefer_brownian": true, "deliberate_euler_ancestral_bug": false,
    "image_format": "png",
    "stream": "msgpack",
    "characterPrompts": [
      { "prompt": "...", "uc": "...", "center": { "x": 0.35, "y": 0.5 }, "enabled": true }
    ],
    "v4_prompt": {
      "caption": { "base_caption": "<scene>", "char_captions": [ { "char_caption": "...", "centers": [ { "x": 0.35, "y": 0.5 } ] } ] },
      "use_coords": true, "use_order": true
    },
    "v4_negative_prompt": {
      "caption": { "base_caption": "<negative>", "char_captions": [ { "char_caption": "...", "centers": [...] } ] },
      "legacy_uc": false
    },
    "negative_prompt": "<negative>"
  }
}
```

配套常量（同样来自 `novel-v5-request.js`）：

- `qualityPresetId`：`standard` = `very aesthetic, masterpiece, no text`；`light` = `very aesthetic, amazing quality, no text`；`none` = 空。质量词由**代码**追加进正向，不交给 LLM。
- `ucPresetId`：`heavy` / `light` / `furryFocus` / `humanFocus` / `none`，各自是一整段负面预设。
- V5 Full 且 `ucPresetId !== 'none'` 时，负向自动前置 `nsfw`（除非正向已含 `nsfw`）——这是 NAI 官方前端的隐藏行为，漏了会导致 NSFW 内容意外出现。
- 默认值：`scale 7`、`steps 23`、`cfg_rescale 0`。
- V5 Medium：`steps` 必须 14、采样器必须 `k_euler_ancestral`（蒸馏模型限制），UI 要锁死。

**落地方案**

1. 新增 `lib/nai/capabilities.js`：`MODEL_IDS` + `getModelCapability(model)`，返回 `{ family, transport, centerMode, maxCharacters, supportsV5Presets, supportsTransparentBackground, lockedSteps, lockedSampler }`。`server.js` 与前端共用（前端通过 `/api/meta` 或打包进 config 下发）。
2. 新增 `lib/nai/payload.js`：
   - `buildLegacyPayload(novai, compiled)`（把现有 `buildNaiPayload` 迁过来，加角色字段）
   - `buildV5Payload(novai, compiled)`（上方样例）
   - `resolveNaiEndpoint(baseUrl, transport)`
3. 新增 `lib/nai/v5-stream.js`：NDJSON 风格的帧读取器（4 字节长度 + msgpack），自写**最小 MessagePack 解码器** `lib/msgpack/decode.js`（约 120 行，覆盖 fixmap/fixarray/fixstr/bin/int/float/bool/nil；带长度上限）。不引入 `@msgpack/msgpack`，保持零构建。
4. 新增 `lib/nai/transport.js`：
   - legacy：沿用 axios arraybuffer + ZIP（现有逻辑）
   - v5：axios `responseType:'stream'` 或原生 `fetch` + `FormData`/`Blob`（Node 18 自带），字段 `request`
   - 中间帧回调：把 `intermediate` 帧转成 data URL，通过现有 SSE 推给前端做预览（顺带解决"生成中没东西看"）
5. 兼容/回退：配置项 `novelai.v5Transport: 'auto' | 'stream' | 'legacy'`。`auto` 时 V5 走 stream，遇到 404/415 自动降级 legacy 并记一条诊断（自定义反代可能没实现新端点）。
6. UI（`public/index.html:250` 生成参数段、`public/app.js:1738 collectNaiSettings`）：
   - 模型下拉增加 `V5 Full (Medium)`；选中后 steps/采样器置灰并显示"蒸馏模型固定 14 步"。
   - 质量增强从单个开关拆成两个下拉：`质量预设`（standard/light/none）+ `负面预设`（heavy/light/furryFocus/humanFocus/none）。
   - 透明背景开关（`straight_alpha` + `tag_hint_transparent_background`），仅 V5 显示。

**验收**

- V5 Full / V5 Curated / V5 Medium 三档都能出图，`flow` 阶段 SSE 能看到"接收第 n 帧 / 生成中预览"。
- 同一 seed、同参数下，V5 出图与 NAI 官网一致（至少尺寸/步数/质量词可核对）。
- 人为中断连接：报"流被截断"，不留半张图；错误帧能把上游文案带出来。
- `npm run verify` 新增：payload 快照、帧解析（正常/截断/超长/未知事件）、能力表、降级逻辑，约 20 项。

**风险**：流式端点尚未公开文档，属于逆向协议；NAI 改版会失效。对策：能力表与解析器独立成模块 + 失败自动降级 + 诊断面板留原始帧类型。

**工作量**：3–4 人日（含测试与前端预览）。

---

### P0-2 提示词结构升级：一行 tags → `scene + characters[]`

**现状**

`server.js:747 generateTagsWithOpenAi` → `parseLlmOutput`（`server.js:677`）只接受"一行英文 tags + 可选标题"；`normalizeLlmTags`（`server.js:611`）做去重/清洗。系统提示词在 `server.js:107 DEFAULT_SYSTEM_PROMPT`，规则是"输出一行 tags"。

问题：

- 无法表达"哪个 tag 属于哪个角色"，多角色必然串装。
- 无法携带画幅方向、每个角色的局部负面。
- 后期想加角色坐标，没有数据结构可挂。

**LWB 做法**

- `modules/draw/shared/scene-plan-contract.js`：定义 `submit_scene_plan` 工具契约与校验（`parseSubmittedScenePlan`），字段级报错带路径。
- `modules/draw/shared/scene-plan-tool.js`：用 JSON Schema 描述 `images[]`（`title/orientation/scene/characters[]`）与 `characters[]`（`name/form/type/danbooru/appear/costume/action/interact/uc/center`），每个字段的 description 就是给模型的写作规范。
- `modules/draw/shared/prompts/scene-rules.md` 与 `providers/novelai/提示词编写指南-V5.md`：把"写什么、不写什么、60–120 元素的预算、不写否定/因果/质量词、权重语法"写成可编辑的规则块。
- 关键设计：**字段语义只写在 Schema 里**，散文提示只决定"画什么"；provider 差异（坐标模式、interact 语法、uc 作用域）走 profile。

**落地方案（分两步，先兼容后切换）**

步骤 1（不破坏现有流程）：让 LLM 输出 JSON，失败自动回退到"一行 tags"。

```json
{
  "title": "12 字以内标题",
  "scene": "1girl, 2boys, classroom, sunset, ...",
  "negativeExtra": "",
  "characters": [
    {
      "name": "爱丽丝",
      "danbooru": "alice_(original)",
      "appear": "long silver hair, red eyes",
      "costume": "white dress, black ribbon",
      "action": "sitting, looking at viewer",
      "uc": "hat",
      "center": { "x": 0.35, "y": 0.5 }
    }
  ]
}
```

- 用 OpenAI 兼容的 `response_format: { type: 'json_object' }`（DeepSeek/OpenAI 都支持）；不支持时回退普通补全 + 提取首个 `{...}`。
- `parseLlmOutput` 增加 `mode: 'json' | 'tags'`，JSON 校验失败 → 追加一条纠错消息重试 1 次（LWB 的 `buildToolProtocolRetryCorrection` 思路：只带报错路径，不回放上轮输出，省 token）。
- 系统提示词改成"规则块"结构，默认内容直接改编 LWB 的 V4.5/V5 指南（去掉 ST 专属名词）：
  - 总量预算 60–120 元素；只写看得见的东西
  - 不写质量词/画师名/权重（由系统拼接）
  - 角色词按 `type → danbooru → appear → costume → action` 顺序
  - `costume` 写持续状态（衣着、穿戴状态、非人特征），`action` 只写瞬时动作
  - 不写否定句、不写因果与时间（用视觉状态替代）
  - 多角色各写各的，环境/镜头/光影写在 `scene`

步骤 2：记录结构升级（见第 5 节），旧记录 `llmTags` 保留为 `scene` 的兼容字段。

**验收**

- 同一段双人描述，产出 2 个 character 且外貌不交叉；单人也工作。
- LLM 返回坏 JSON（截断、多段、字段缺失）时：自动重试 1 次，仍失败回退 tags 模式，不报错中断。
- 提示词块可在"提示词编排"里被用户整段替换（复用现有 `promptBlocks` 机制，`server.js:235`）。
- 新增 verify：JSON 解析 12 例（含恶意/超长/嵌套）、回退路径、字段裁剪。

**工作量**：3 人日。

---

### P0-3 角色提示词 + 坐标（多角色一致性）

**现状**

`buildNaiPayload` 里写死 `char_captions: []`、`use_coords:false`、`v4_prompt.caption.base_caption = prompt`。所有角色词混在整图 prompt 里，双人以上必然互相污染（发色、服装互换）。

**LWB 做法**

- `modules/draw/shared/character-prompts.js`：
  - 拼接顺序 `type → danbooruTag → appearance`（`buildKnownCharacterPrompt`）
  - `removeDuplicateTags(text, fixedText)`：服装/动作里与固定外貌重复的 tag 去掉，但**带权重/括号语法的 tag 一律保留**（用户有意写法）
  - 坐标网格 `A1–E5 → x/y ∈ {0.1,0.3,0.5,0.7,0.9}`，V5 用 0–1 归一化
- `modules/draw/providers/novelai/compiler.js:130-202`：`use_coords` 只在有角色 center 非 (0.5,0.5) 时为 true；`characterPrompts[]` + `v4_prompt.caption.char_captions[].centers` + `v4_negative_prompt` 的逐角色 uc 同时下发；V3 退化：角色词直接拼进 `input`/`negative_prompt`。
- `character-library.js`：角色库对象 `{characters, groups}`，字段 `name/aliases/type/appearance/negativeTags/danbooruTag/outfits/forms`；导入导出带版本号（`novel-draw-characters` v4/v5），本机状态（enabled/locked）不进导出文件。

**落地方案**

1. 编译器 `lib/nai/compile.js`：
   ```js
   compileScene({ scene, characters, novelai, model }) => {
     input, negativePrompt,
     characterPrompts: [{ prompt, uc, center, enabled }],
     charCaptions, negativeCharCaptions,
     useCoords
   }
   ```
   - V3/Furry：角色词平铺进 input/negative（与 LWB 一致），不发 `characterPrompts`。
   - V4/V4.5：发 `characterPrompts` + `v4_prompt`/`v4_negative_prompt`，`params_version: 3`。
   - V5：同上但 `params_version: 4` 且 `use_coords: true`。
   - `char_captions` 与 `characterPrompts` 必须同源同序：LWB 是同时下发、由同一份编译结果派生；两处不一致时无法预测 NAI 以哪份为准，必须由单一函数产出。
2. 去重规则照搬 `removeDuplicateTags`（含 `-?\d*\.?\d+::`、`(x:1.2)`、`[x]`、`{x}` 的保护逻辑）。
3. 前端角色编辑：在"提示词编排"下新增角色列表（P0 阶段先做**本次请求的临时角色**，不做库）：
   - 每行：名称、Danbooru tag、外貌、服装、动作、局部负面、位置（3×3 简化网格，落库仍是 0–1 坐标）
   - 最多 6 个（V5 上限 10，先保守）
   - 空角色行自动丢弃；没有角色时不发任何角色字段（避免空数组触发 400）
4. 元数据：PNG 内嵌的 `NAI-Atelier` JSON 增加 `characters: [...]`、`useCoords`、`schemaVersion`；sidecar 同步。灯箱重画时能还原角色列表。

**验收**

- 双人图（一金发一黑发）连续 5 个 seed 不串发色/服装；局部 `uc` 生效（如给 A 加 `hat` 后 A 不戴帽、B 不受影响）。
- V3 模型下不发送 `characterPrompts`，不报 400。
- 旧记录（无 characters）重画时走老路径，输出不变。
- verify：编译器 15 例（V3/V4/V4.5/V5 × 有/无坐标 × 有/无 uc）、去重边界 8 例。

**风险**：V4.5 的 `v4_prompt` 与 `characterPrompts` 双写容易漏一处；用同一份编译结果生成两处，禁止手写第二份。

**工作量**：4–5 人日（编译器 2 + UI 2 + 测试 1）。

---

### P0-4 错误分类 + 重试退避

**现状**

`requestNovelAi`（`server.js:930`）只做状态码 → 中文提示的映射（401/402/429/5xx），**不重试**；网络错误统一 `cleanAxiosNetworkMessage`。任务失败后用户只能手动再点一次。

**LWB 做法**

- `modules/draw/providers/novelai/novel-request-retry.js`：attempt 0 首试；429（前端直连或上游响应）最多再试 2 次，延迟按 `retryDelayMs * (attempt+1)` 递增；5xx 只重试 1 次；其他错误直接抛。
- `modules/draw/providers/novelai/novel-draw.js:377` `ErrorType`：`input/network/auth/quota/busy/parse/llm/llm_empty/timeout/agent_config/prompt_expansion/tool_protocol/scene_schema/provider/request_config/scene_placement/aborted/unknown`，每种带 label + 建议文案。
- 关键区分：**"未提交" vs "已提交但结果未知"**（`image-request-outcome.js`）。429/5xx 是明确拒绝，可安全重试；连接中断可能已经扣 Anlas，不能盲目重发。

**落地方案**

1. 新增 `lib/errors.js`：`AppError(message, status, code)` 已有，补一张 `ERROR_CODES` 表（code → 用户文案 + 是否可重试 + 建议操作）。
2. `requestNovelAi` 外层加 `withRetry`：
   - 可通过 `signal` 取消（保留现有取消语义）
   - 429：最多 3 次尝试，延迟 1s/2s（可配置），并把 `Retry-After` 透传到 UI
   - 5xx：重试 1 次
   - 402/401/403：不重试
   - 超时/连接重置：不自动重试，但把 job 标记 `unknown`，UI 提示"可能已扣点，请先看画廊再决定是否重发"
3. 前端：错误 toast 从"一句话"升级为"分类 + 建议动作"（如"额度不足 → 去订阅页 / 换 V4.5"）。
4. 与队列结合：重试期间 job 状态 `retrying`，SSE 推进度，不占并发槽。

**验收**：mock 上游 429→429→200 时最终成功且总耗时符合退避；403 不重试；取消在退避等待中也能立即生效。

**工作量**：1.5 人日。

---

### P1-1 Vibe 氛围转移

**现状**：完全没有。风格一致只能靠画师串和提示词。

**LWB 做法**

- `modules/draw/providers/novelai/vibe.js`：编码缓存 key = `模型键@information_extracted`（如 `v4-5full@0.70`），只允许 V4/V4.5 模型键；强度 clamp 0–1（默认 0.6）；info_extracted 保留 2 位小数。
- `vibe-encoding.js`：编码服务按"图 + 模型 + info"去重，同一张图同参数只编码一次；编码消耗 Anlas，所以必须缓存。
- `compiler.js:146-154`：`reference_image_multiple_cached: [{ cache_secret_key, data }]` + `reference_strength_multiple: [...]`，并置 `normalize_reference_strength_multiple: true`；没有参考图时**不输出**这两个字段。
- 端点：`/ai/encode-vibe`。

**落地方案**

1. 服务端 `POST /api/nai/encode-vibe`：入参 `{ imageId | 上传, model, informationExtracted }`，把编码结果存 `data/vibes/<id>.b64`（单条 100KB 级，别塞进 config.json），元数据 `{ model, info, createdAt, sourceImage }` 写索引。
2. 生成请求新增 `vibeRefs: [{ id, strength }]`，编译时按当前模型过滤（V5/ V3 忽略并提示）。
3. UI：
   - 生成参数区新增"氛围参考"：从画廊选图（或上传），滑块 `信息提取 0–1`、`强度 0–1`
   - 首次使用提示"编码会消耗 Anlas，之后复用不再扣费"
   - 参考图卡片显示编码状态（未编码/编码中/已缓存）
4. 元数据记录 vibe 引用（存 id + 强度，不存 base64）。

**验收**：同图同模型第二次生成不再调用 encode；V5 下 UI 直接隐藏该模块；编码失败不影响出图（降级为无 vibe）。

**工作量**：3 人日。

---

### P1-2 角色库（轻量版）

**现状**：无。每次都要重写外貌，且 LLM 每次措辞不同，跨图不稳定。

**LWB 做法**（`character-library.js` 969 行，读前 140 行即可抓要点）

- 库对象 `{characters, groups}`，纯函数、返回新对象
- 分组有开关，角色有效启用 = 组开 && 角色开；关组不影响角色自身状态
- `locked` 只在本机生效，导入时保护上锁项
- 导出文件带类型/版本（`novel-draw-characters` v4/v5），**本机状态一律不导出**
- 多形态（forms）：角色顶层是第一形态，`forms` 只存额外形态
- 上限：50 组、组名 32 字、导入 5MB / 5000 条

**落地方案（只借数据模型，不借 UI 复杂度）**

```json
// data/characters.json
{
  "version": 1,
  "characters": [
    {
      "id": "char-xxx",
      "name": "爱丽丝",
      "aliases": ["小爱"],
      "type": "girl",
      "danbooruTag": "alice_(original)",
      "appearance": "long silver hair, red eyes, pale skin",
      "negativeTags": "",
      "outfits": [{ "name": "默认", "tags": "white dress, black ribbon" }],
      "createdAt": "...", "updatedAt": "..."
    }
  ]
}
```

- UI：侧栏或"提示词编排"内新增"角色库"抽屉，列表 + 搜索 + 新建/编辑/删除 + 导出/导入 JSON。选择角色 → 填入本次请求的角色行（可再改服装/动作）。
- 多形态先不做（`forms` 字段留空占位，导入时忽略未知字段）。
- 与同步：`characters.json` 纳入同步快照需谨慎（新增文件要升 `SNAPSHOT_VERSION` 并补 merge 规则）；**第一版不参与同步**，只做本地 + 手动导出。

**验收**：同一角色连续 10 张图发色/瞳色一致；导入 LWB 导出的 v4 JSON 能识别（字段映射兼容），未知字段不报错。

**工作量**：4 人日（数据 1.5 + UI 2 + 导入导出 0.5）。

---

### P1-3 一段描述 → N 张分镜（场景规划简化版）

**现状**：一次生成一张图；多图只能重复点。没有"这段剧情拆几个镜头"的概念。

**LWB 做法**

- `scene-planner.js` + `scene-planner-executor.js`：读聊天正文 → LLM 用 `submit_scene_plan` 工具一次提交全部任务 → 校验 → 逐张执行
- `scene-plan-tool.js`：`images[]` 含 `index/insert_after/title/orientation/scene/characters[]`
- `orientation` 规则写进 Schema description：竖幅=单人/近景/两人贴近；横幅=三人以上群像/wide shot/开阔环境
- 重试 3 次（默认），区分"工具协议错误"与"内容校验错误"，纠错消息只带路径不回放全文

**落地方案（去掉聊天相关字段）**

1. 输入框支持"分镜模式"：用户在描述前加 `分镜:` 或勾选开关，LLM 产出：

```json
{ "images": [
  { "title": "她把伞递过来", "orientation": "portrait",
    "scene": "rain, street, night, ...",
    "characters": [ { "name": "爱丽丝", "costume": "...", "action": "...", "center": {"x":0.4,"y":0.5} } ] }
] }
```

   约束：1–4 张（保守，Anlas 成本可控）、每张 1–3 角色、`title ≤ 14 字`、`orientation` 只两值。
2. 服务端：`POST /api/jobs` 的 spec 支持 `plan` 数组；队列按顺序执行 N 张，共用一个 `recordId`，每张生成一个 history item（带 `imageIndex`），首张成功即入库，后续失败可单独重试。`orientation` 直接映射尺寸：`portrait → 832×1216`、`landscape → 1216×832`（V5 支持非正方形，沿用现有 64 对齐的 `normalizeDimension`，`server.js:221`）；用户手动改过尺寸时以用户为准。
3. 前端：提交前弹"本次将生成 4 张，约消耗 X Anlas（估算）"，可逐张取消；生成中显示"第 2/4 张 · 正在采样"。
4. 与现有"记录多版本"兼容：一个分镜计划 = 一个 variant 的 `plan`，`llmTags` 存拼接后的整图 scene（旧字段不废）。

**验收**：4 张分镜按顺序入同一画册；中途取消第 3 张，前两张保留且记录可继续；`npm run verify` 覆盖计划校验（0 张/5 张/坏 orientation/超长 title）。

**工作量**：5 人日。

---

### P1-4 队列持久化 + 重启恢复

**现状**：`createJob`（`server.js:4057`）纯内存，`MAX_JOB_HISTORY = 50`；进程重启队列全丢，正在跑的图也没有"结果未知"提示。

**LWB 做法**

- `backend-image-jobs.js`（691 行）：后端任务独立于浏览器，`/v1/jobs` 提交、`/status` 查询、`/v1/cancel` 取消
- 明确契约：只有 404 `job_not_found` 才能作废本地恢复记录；网络错误/超时**不能**认为任务消失
- `draw-run-recovery.js` / `pending-image-jobs.js`：前端持久化恢复记录，重连后重挂

**落地方案（不引入独立进程）**

1. `data/jobs.json`：每次 enqueue/状态变更原子写（复用 `atomicWriteJson`，`server.js:1368`），只存最近 20 条。
2. 启动时：`running` → `interrupted`，UI 提示"上次有 1 个任务中断，可能已扣点"，提供"查看画廊/重新提交"两个动作。
3. 任务结果改为**先落盘再改状态**：图片写成功 → 写 history → 标记 done；避免"标记成功但文件没写"。
4. 与同步冲突：`jobs.json` 不进同步快照。

**验收**：生成中 kill -9 再启动，队列显示 interrupted，不重复扣点；kill 在"写图前"时重提不产生重复图片。

**工作量**：2 人日。

---

### P1-5 请求诊断面板（可复现）

**现状**：出问题只能看服务端 console；用户拿不到"到底发了什么"。

**LWB 做法**

- 设置页"最近请求记录"：保留最近 N 次请求的关键信息
- 错误分类 + 场景规划链路可视化（`scene-planner-chain-view.js`）
- 后端任务状态机可见（排队位置、当前第几张）

**落地方案**

1. 每次生成落一条 `data/diagnostics/<jobId>.json`（保留最近 50 条，自动清理）：
   - `request`: 端点、模型、参数快照（**Key 脱敏为 `sk-***`**）、`characterPrompts` 摘要
   - `response`: 状态码、耗时、上游 `x-request-id`、帧数量
   - `result`: seed、尺寸、prompt 各段（base/quality/negative/characters）
2. UI：任务卡片"查看详情"→ 弹窗，分三段（请求/提示词/结果），一键复制为 Issue 用的脱敏 JSON。
3. 与灯箱打通：历史图详情里显示"当时用的参数"，`重新用这套参数` 按钮（现有重画已有基础，`server.js:3849`）。

**验收**：模拟 400，面板能显示上游原始报错文本；导出的诊断 JSON 不含 API Key（加 verify 断言）。

**工作量**：1.5 人日。

---

### P2-1 图库性能：分页 / 懒加载 / 缩略图 / ZIP

**现状**：`MAX_HISTORY = 200`，`renderGallery`（`public/app.js:2401`）一次性渲染全部卡片，图片直接引全尺寸 PNG（832×1216，1–2MB）；只有 `loading="lazy"`。

**LWB 做法**

- `gallery-cache.js`：IndexedDB 存预览（`xb_novel_draw_previews`，v4），内存缓存 64 条、objectURL 128 条，跨标签页 `BroadcastChannel` 同步；分页默认 24、单次上限 500
- 服务端自动保存 + 按日期分文件夹 + 压缩 JPEG + 3 天自动清理
- `gallery-zip-download.js`：批量导出 ZIP

**落地方案（按成本从低到高）**

1. **分页/增量渲染**（0.5 人日）：首屏 40 张，滚动到底加载下一批（`IntersectionObserver`），筛选/排序时重置。零依赖、立刻见效。
2. **ZIP 批量导出**（0.5 人日）：服务端已有 `adm-zip`，新增 `GET /api/history/archive?ids=...`，流式写临时文件后下载；上限 200 张 / 500MB，超限提示。
3. **缩略图**（2 人日，可选）：不引入 `sharp` 的前提下，最省事的方案是生成成功后在**浏览器端**用 canvas 压一张 360px JPEG，`POST /api/history/:id/thumb` 存 `outputs/.thumbs/<id>.jpg`；画廊 `<img src>` 指向缩略图，灯箱再取原图。缩略图是派生文件，不进同步、可在缺失时回退原图。
4. 清理看板（P2，可选）：统计 `outputs/` 体积、按画册/月份展示，"建议清理"列表（回收站 300 上限已有）。

**验收**：200 张画廊首屏渲染 < 500ms（本地）；缩略图缺失时自动回退；ZIP 导出 100 张成功且文件名保留。

**工作量**：3–4 人日（1、2 必做，3 视情况）。

---

### P2-2 工程化拆分与测试（决定后续速度）

**现状**：`server.js` 5048 行、`public/app.js` 5163 行，单文件承载 227 个函数；测试靠 `scripts/verify.js` 的 244 项集成断言。

**LWB 做法**：`modules/draw` 下 432 个文件、**136 个 `.test.js`**，纯函数与副作用分离（`character-forms.js`、`character-prompts.js`、`scene-plan-contract.js` 都能单测），ESLint + `npm run check`。

**落地方案（渐进，不打断功能开发）**

1. 先抽"纯函数层"到 `lib/`：`lib/nai/{capabilities,payload,compile,v5-stream,msgpack}`、`lib/prompt/{schema,parse,dedupe}`、`lib/errors.js`。`server.js` 只保留路由/存储/队列，用 `require` 引回，行为不变。
2. 每抽一个模块补对应单测（Node 自带 `node:test`，零依赖）：目标新增 60–80 项。`scripts/verify.js` 继续跑端到端，单测单独 `npm run test:unit`。
3. 前端：`public/app.js` 按"设置/画廊/队列/灯箱/角色"拆成 ES module（原生 `<script type="module">`，无需构建），保留全局 `state` 单例避免大改。
4. 加 ESLint（可选，`npx eslint` 不进依赖锁）或至少 `node --check` + 统一格式化；CI 可先只跑 `npm run verify && npm run test:unit`。

**验收**：拆分后 `verify` 244 项全绿；单测可在无网络下 3 秒内跑完；`server.js` 降到 3000 行以内。

**工作量**：5–6 人日（分多次做，不一次性重构）。

---

### P2-3 多后端：只预留，不实现

LWB 有 SD WebUI / ComfyUI / Gemini / GPT Image，因为它是通用绘图插件。我们的产品叙事是"NovelAI 工作台 + 本地资产库"，加多后端会稀释体验、翻倍维护成本。建议：

- 只在 `lib/nai/transport.js` 之上留一层 `Provider` 形状（`generate(request) → { imageBuffer, seed, meta }`），未来接 SD 时不改队列/存储/画廊。
- 真要做，优先级排在所有 P0/P1 之后，且先做 ComfyUI（本地免费，用户呼声最高）。

---

## 4. 不借鉴清单（以及为什么）

| LWB 能力 | 不借的原因 | 例外/替代 |
|----------|------------|-----------|
| 聊天楼层按钮、`[img:TAG]` 插图、插图点定位 | 依赖 SillyTavern 消息模型，我们是独立应用 | 分镜计划（P1-3）替代"一次多图" |
| 世界书 / 角色卡绑定 / 分组预设 | 宿主概念，我们没有 | 角色库 + 手动选择 |
| 自动学习角色（从正文抽角色） | 需要持续聊天上下文；误判成本高 | 手动建库 + 从记录"另存为角色"（可后置） |
| IndexedDB 作为主存储 | 本地服务端文件更可靠，且我们已有同步与元数据 | 只做前端预览缓存（P2-1 缩略图） |
| server-plugin 独立后台进程 | 部署复杂度翻倍，单人使用场景收益低 | 队列持久化（P1-4） |
| 多 Provider 抽象 | 见 P2-3 | 预留接口 |
| 大而全的 iframe 兼容 UI | 与我们移动端优先的设计冲突 | 只借交互思路（抽屉、角色卡） |
| 引入 `@msgpack/msgpack` 等重依赖 | 破坏零构建/少依赖 | 自写最小解码器 |

---

## 5. 数据结构与兼容性

### 5.1 新增文件

| 文件 | 内容 | 进同步？ | 上限 |
|------|------|----------|------|
| `data/characters.json` | 角色库 | 第一版否 | 200 角色 |
| `data/vibes/index.json` + `data/vibes/<id>.b64` | Vibe 编码缓存 | 否（设备相关） | 100 条 / 单条 2MB |
| `data/jobs.json` | 队列快照 | 否 | 20 条 |
| `data/diagnostics/<jobId>.json` | 请求诊断 | 否 | 50 条，7 天 |

### 5.2 现有结构扩展（向后兼容）

```jsonc
// records.json：variant 增加 plan
{
  "variants": [{
    "id": "...", "title": "...", "llmTags": "...",   // 保留：整图 scene 的兼容视图
    "scene": "...", "characters": [ /* 角色数组 */ ],
    "plan": { "images": [ /* 仅分镜模式 */ ] },
    "schemaVersion": 2
  }]
}
```

- 读取时 `schemaVersion` 缺省 = 1；`llmTags` 优先，`scene` 缺失时回填。
- 写入统一走 `normalizeRecord`（`server.js:1584`），新增字段做白名单裁剪。
- PNG `NAI-Atelier` 元数据增加 `schemaVersion`、`characters`、`vibeRefs`、`requestId`。注意 `buildMetadataSnapshot`（`server.js:1217`）是**显式字段白名单**，新字段不加进去就不会写进 PNG，只存在于 sidecar 之外的运行时对象里；三处（`buildMetadataSnapshot`、`makeHistoryRecord`、`publicRecord`）要同步补。

### 5.3 同步

- 新文件默认不进快照；若以后要同步角色库：升 `SNAPSHOT_VERSION`、`lib/sync-merge.js` 加合并规则（按 `updatedAt` 新者胜 + 墓碑），并补 `npm run test:sync` 用例。
- Vibe 编码与设备/模型相关，永不同步。

---

## 6. 实施路线图

### 迭代 1：协议与可靠性（约 1 周）

1. P0-1 V5 协议（含能力表、msgpack 解码、中间帧预览、降级）
2. P0-4 错误分类 + 重试
3. P1-5 请求诊断面板
4. 顺带：补 `nai-diffusion-5-full-medium` 型号与参数锁

验收：V5 三型号可出图；429 自动恢复；诊断面板可用；`npm run verify` 全绿。

### 迭代 2：角色与风格（约 1.5 周）

1. P0-2 结构化提示词（JSON + 回退）
2. P0-3 角色提示词与坐标（先临时角色，接 P1-2 库）
3. P1-1 Vibe
4. P1-2 角色库（CRUD + 导入导出）

验收：双人图不串装；Vibe 二次生成不重复编码；角色库可导入 LWB v4 文件。

### 迭代 3：批量与资产（约 1 周）

1. P1-3 分镜模式（1–4 张）
2. P1-4 队列持久化
3. P2-1 分页 + ZIP（缩略图视情况）
4. P2-2 第一批模块拆分（`lib/nai/*`）

验收：4 张分镜一次跑完；kill -9 后队列可恢复；画廊首屏明显变快。

---

## 7. 风险与对策

| 风险 | 影响 | 对策 |
|------|------|------|
| V5 流式协议是逆向实现，NAI 改版即失效 | 高 | 能力表 + 解析器隔离；失败自动降级 legacy；诊断面板保留原始帧类型；配置项可强制 legacy |
| Anlas 成本 | 中 | 分镜前预估并确认；Vibe 编码缓存；诊断面板显示"本次估计消耗" |
| 多角色双写不一致（`characterPrompts` vs `char_captions`） | 中 | 单一编译函数产出两处；快照测试断言同源同序 |
| 旧数据兼容 | 中 | `schemaVersion` + 读取回填 + 旧记录走旧路径；verify 加旧 fixture |
| 同步冲突（新增文件） | 中 | 第一版不同步；要同步时按 `updatedAt` + 墓碑，补 test:sync |
| API Key 泄漏到诊断/日志 | 高 | 统一脱敏函数；verify 断言导出 JSON 不含 `sk-`/Bearer；日志只打前缀 |
| 移动端 UI 被角色/分镜撑爆 | 中 | 角色编辑放全屏抽屉；分镜计划放提交前弹窗；沿用现有底部 Tab 结构 |
| 零依赖被打破（msgpack/sharp） | 低 | msgpack 自写；缩略图走浏览器 canvas |
| 单文件继续膨胀 | 中 | 迭代 3 强制拆 `lib/nai/*`，新功能只进新模块 |

---

## 8. 验收清单

命令：

```bash
npm run verify        # 现有 244 项 + 新增（目标 300+）
npm run test:sync     # 10 + 32 项，新文件不进快照时不应变化
npm run test:unit     # 新增：node:test 纯函数单测
```

人工检查：

- [ ] V5 Full / Curated / Medium 各出一张，参数与官网一致
- [ ] 同一 seed + 参数重复出图，像素级一致（除随机因素）
- [ ] 双人图 5 个 seed 不串外貌
- [ ] 429 限速时自动重试并成功；取消按钮在重试等待中生效
- [ ] 断网生成：报"网络/结果未知"，不重复扣点
- [ ] kill -9 后重启：队列显示中断，画廊无半张图
- [ ] 诊断 JSON 无 Key；可一键复制
- [ ] 200 张画廊滚动流畅；ZIP 导出 100 张可解压
- [ ] 移动端：角色抽屉、分镜确认弹窗不溢出
- [ ] 旧记录（v1.9.1 生成）重画结果与升级前一致

---

## 附录 A：坐标网格

| 网格 | x | y | 网格 | x | y |
|------|---|---|------|---|---|
| A1 | 0.1 | 0.1 | C3 | 0.5 | 0.5（默认，省略） |
| B2 | 0.3 | 0.3 | D4 | 0.7 | 0.7 |
| E5 | 0.9 | 0.9 | — | — | — |

内部统一存 `{x,y}`（0–1）。网格只是 LLM/UI 的输入形式，编译时统一换算：LWB 的 `normalizeCharacterCenter` 同时接受 `"C3"` 与 `{x,y}`，产出归一化坐标后再发给 NAI（V4 与 V5 都发归一化坐标，V5 校验更严）。

## 附录 B：错误码表（建议）

| code | 触发 | 可重试 | 用户文案 |
|------|------|--------|----------|
| `NAI_API_KEY_MISSING` / `NAI_AUTH` | 401/403 | 否 | API Key 无效或无权限 |
| `NAI_QUOTA` | 402 | 否 | Anlas 不足或订阅不可用 |
| `NAI_BUSY` | 429 | 是（≤2 次） | 请求过于频繁，已自动重试 |
| `NAI_UPSTREAM` | 5xx | 是（1 次） | 服务暂时不可用 |
| `NAI_TIMEOUT` | 超时 | 否（标记未知） | 超时，可能已扣点 |
| `NAI_STREAM_INVALID` | 帧解析失败 | 否 | 响应流异常，请重试或切换旧协议 |
| `LLM_JSON_INVALID` | 结构化输出失败 | 是（1 次纠错） | 模型输出格式异常，已重试 |
| `PLAN_INVALID` | 分镜计划校验失败 | 是（1 次） | 分镜计划不合规：{路径} |
| `QUEUE_INTERRUPTED` | 重启恢复 | — | 上次任务中断，可能已扣点 |

## 附录 C：对照代码索引（LWB）

| 主题 | 文件 |
|------|------|
| 模型能力 | `modules/draw/providers/novelai/novel-model-capabilities.js` |
| V5 请求体 | `modules/draw/providers/novelai/novel-v5-request.js` |
| 通用编译（V3/V4/V4.5/Vibe） | `modules/draw/providers/novelai/compiler.js` |
| V5 流解析 | `modules/draw/providers/novelai/novel-v5-stream.js`、`modules/draw/server/transport.js` |
| 角色提示词 | `modules/draw/shared/character-prompts.js` |
| 角色库 | `modules/draw/shared/character-library.js`、`character-forms.js` |
| 场景规划契约 | `modules/draw/shared/scene-plan-contract.js`、`scene-plan-tool.js`、`scene-planner.js` |
| 提示词指南 | `modules/draw/shared/prompts/scene-rules.md`、`providers/novelai/提示词编写指南-V5.md`、`TAG编写指南-V4.5.md` |
| 重试/错误 | `novel-request-retry.js`、`novel-draw.js`（ErrorType）、`shared/image-request-outcome.js` |
| Vibe | `vibe.js`、`vibe-encoding.js` |
| 图库/导出 | `shared/gallery-cache.js`、`gallery-zip-download.js` |
| 后台任务 | `shared/backend-image-jobs.js`、`draw-run-recovery.js` |

## 附录 D：本仓库改动点索引

| 主题 | 位置 |
|------|------|
| 模型/参数默认值 | `server.js:137-179`（DEFAULT_CONFIG） |
| 系统提示词 | `server.js:107-116` |
| LLM 输出解析 | `server.js:611 normalizeLlmTags`、`677 parseLlmOutput`、`747 generateTagsWithOpenAi` |
| 提示词拼接 | `server.js:825 promptTags`、`836 tagDedupeKey`、`853 buildFinalPrompt` |
| NAI 请求 | `server.js:873 buildNaiEndpoint`、`879 buildNaiPayload`、`930 requestNovelAi`、`1020 extractImageFromNaiResponse` |
| 渲染/记录 | `server.js:3567 renderWithNovelAi`、`3598 makeHistoryRecord`、`3655 runGeneration` |
| 队列 | `server.js:4057 createJob`、`4221 processQueue`、`4255 enqueueJob`、`4267 cancelJob` |
| 元数据 | `server.js:1217 buildMetadataSnapshot`、`1165 embedPngMetadata` |
| 路由 | `server.js:4361-5010` |
| 前端设置 | `public/app.js:1738 collectNaiSettings`、`1807 renderNaiPresetSelect` |
| 前端画廊 | `public/app.js:2401 renderGallery`、`2434 renderRecordGallery` |
| 页面结构 | `public/index.html:250`（生成参数）、`327`（提示词编排）、`448`（历史作品）、`595`（队列） |
