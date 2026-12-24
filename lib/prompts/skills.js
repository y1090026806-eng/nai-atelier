'use strict';

/**
 * NAI Atelier 应用内模块化 Prompt Skills 引擎（v3.0+）。
 *
 * 采用渐进式按需组装（Progressive Disclosure）架构，把提示词能力拆为两层：
 * 1. 用户可选创作技能（Creative Skills）：多人互动强化、电影光影张力、定妆立绘设定、NSFW 精确术语（默认关，不污染全年龄出图）；
 * 2. 运行时环境感知技能（Runtime Context Skill）：自动将当前目标模型家族（V5 / V4.5 / V3）、
 *    真实画布宽高与画幅构图、工坊出场角色库人设/换装、Precise Reference（服装/画风避让）与 Img2Img 状态注入请求。
 *
 * 纯逻辑模块：无 IO、无外部依赖，主工坊与漫画分镜编剧共用。
 */

const CREATIVE_SKILLS = Object.freeze([
  {
    id: 'interaction',
    label: '多人互动强化',
    shortLabel: '多人互动',
    description:
      '启用 NovelAI V4.5/V5 官方 source# / target# / mutual# 动作施受方向前缀、视线对焦与防穿模站位约束。',
    prompt: [
      '## 激活技能：多人互动与施受方向强化（Interaction Skill）',
      '- 多角色发生接触或指向性互动时，必须在对应角色的 `prompt` 中配合使用 NovelAI 官方动作方向标签：',
      '  - 动作发起方写 `source#动作`（如 `source#hug`, `source#feeding`, `source#hand on another\'s shoulder`）；',
      '  - 动作承受方写 `target#动作`（如 `target#hug`, `target#feeding`）；',
      '  - 双方对称互动在两侧均写 `mutual#动作`（如 `mutual#holding hands`, `mutual#eye contact`）。',
      '- 严格校验视线与朝向自洽（如对视在全局写 `face to face`，角色写 `looking at another, facing another`；背后拥抱注意前后遮挡与手部搭放位置）。',
      '- 合理拉开或贴近 `center` 归一化坐标：并排对话约 `0.33 / 0.67`，亲密贴近/拥抱约 `0.42 / 0.58`，切勿把多人全部重叠在 `0.5`。',
    ].join('\n'),
  },
  {
    id: 'cinematic',
    label: '光影与镜头张力',
    shortLabel: '光影电影感',
    description:
      '强化电影级景别透视、前景景深层次、主辅冷暖光影对比与环境空气感微细节。',
    prompt: [
      '## 激活技能：电影级镜头与光影张力（Cinematic Skill）',
      '- 拒绝平淡证件照机位：主动设计富有叙事感与空间纵深的机位（如 `low-angle shot`, `high-angle shot`, `dutch angle`, `from side`, `over-the-shoulder`）并利用 `foreground, depth of field, blurry background` 拉开前中后景层次。',
      '- 明确主光源方向与冷暖反差：优先运用戏剧化光影（如 `backlighting`, `rim lighting`, `volumetric lighting`, `tyndall effect`, `sidelighting`, `dramatic shadows`, `chiaroscuro`, `warm and cool color contrast`）。',
      '- 精选 3–5 个高表现力微细节增强临场空气感（如发丝受风飞扬 `wind-blown hair`、水面/玻璃反光、空气浮尘或雨滴粒子、衣摆动态褶皱），不堆砌无关杂物。',
    ].join('\n'),
  },
  {
    id: 'character_sheet',
    label: '定妆立绘与设定',
    shortLabel: '定妆立绘',
    description:
      '针对角色库建档与参考图采集优化：保证轮廓完整、服饰结构清晰、无遮挡干净背景。',
    prompt: [
      '## 激活技能：角色定妆立绘与设定图（Character Sheet Skill）',
      '- 构图以清晰展示角色完整外观与服饰结构为第一优先级：默认采用 `full body` 或 `cowboy shot`、自然稳定的站姿/展示姿态，避免极端透视变形、重度暗影遮挡面部或前景杂物挡住服装。',
      '- 细致拆解发型层次、瞳孔特征、服装内外搭款式、材质纹理与标志性配饰（按「款式 + 颜色 + 材质细节」紧邻书写，防止串色）。',
      '- 若用户未指定具体复杂场景，背景保持简洁纯色或柔和几何衬底（如 `simple background, clean background`；开启 V5 透明背景时配合 `transparent background`），便于直接存入资产柜作为精确参考图。',
    ].join('\n'),
  },
  {
    id: 'nsfw_explicit',
    label: 'NSFW 精确术语',
    shortLabel: 'NSFW 特化',
    description:
      '按需启用成人分级权重（0.5::nsfw:: / nsfw）、精确解剖与体位标签及衣服褪落/生理反馈描写（日常默认关闭）。',
    prompt: [
      '## 激活技能：成人向精确视觉表达（NSFW Explicit Skill）',
      '- 准确标注画面尺度分级：轻度擦边/微裸使用 `0.5::nsfw::`，明确裸露或性行为使用 `nsfw`。',
      '- 涉及身体部位、衣物褪落状态与亲密行为时，必须使用标准精确的 Danbooru 英文术语，禁止含糊隐喻：',
      '  - 衣着与露肤状态：`open clothes`, `unbuttoned`, `clothes lift`, `half undressed`, `strap slip`, `topless`, `bottomless`, `nude`, `see-through clothes`, `cleavage`, `sideboob`, `underboob`；脱去的衣物不再写进正向，必要时放入该角色的 `uc`。',
      '  - 解剖与行为体位（按用户描述如实选用）：`nipples`, `pussy`, `penis`, `erection`, `anus`; `fellatio`, `paizuri`, `vaginal`, `anal`, `missionary`, `doggystyle`, `mating press`, `straddling`, `cowgirl position`。',
      '  - 生理与物理微反馈：`blush`, `sweat`, `steaming body`, `heavy breathing`, `tears`, `saliva`, `skin indentation`, `flesh deformation`。',
    ].join('\n'),
  },
]);

const SKILL_MAP = new Map(CREATIVE_SKILLS.map((skill) => [skill.id, skill]));

function listCreativeSkills() {
  return CREATIVE_SKILLS.map(({ id, label, shortLabel, description }) => ({
    id,
    label,
    shortLabel,
    description,
  }));
}

function normalizeSkillIds(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const result = [];
  for (const item of raw) {
    const id = typeof item === 'string' ? item.trim() : '';
    if (!id || !SKILL_MAP.has(id) || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

function buildCreativeSkillsBlock(skillIds = []) {
  const validIds = normalizeSkillIds(skillIds);
  if (validIds.length === 0) return '';
  return validIds.map((id) => SKILL_MAP.get(id).prompt).join('\n\n');
}

/** 根据实际宽高判断画布形态与构图指引，彻底替代旧版盲猜 orientation。 */
function describeCanvasAspect(width, height) {
  const w = Number(width) || 832;
  const h = Number(height) || 1216;
  const ratio = w / h;

  if (ratio <= 0.56) {
    return {
      kind: 'tall-strip',
      summary: `${w}×${h}（超长竖幅条漫画布，宽高比 ${ratio.toFixed(2)}）`,
      guidance: '构图须顺应纵向修长画幅：适合全身站姿、上下空间纵深、高耸建筑/天空留白或高低错落站位，避免横向多人一字排开被裁切。',
    };
  }
  if (ratio < 0.88) {
    return {
      kind: 'portrait',
      summary: `${w}×${h}（竖幅肖像画布）`,
      guidance: '适合单人肖像、半身/七分身（upper body / cowboy shot）、全身立绘或双人前后/贴近构图。',
    };
  }
  if (ratio <= 1.14) {
    return {
      kind: 'square',
      summary: `${w}×${h}（正方构图画布）`,
      guidance: '适合中心对称构图、紧凑双人特写、封面式视觉焦点或环绕式构图。',
    };
  }
  if (ratio >= 1.75) {
    return {
      kind: 'ultrawide',
      summary: `${w}×${h}（电影超宽画幅，宽高比 ${ratio.toFixed(2)}）`,
      guidance: '构图须充分利用横向宽银幕视野：适合宽景镜头（wide shot）、电影感环境叙事、左右黄金分割站位与大纵深光影。',
    };
  }
  return {
    kind: 'landscape',
    summary: `${w}×${h}（横幅宽景画布）`,
    guidance: '适合开阔环境场景、双人/多人左右展开互动（side by side）、中远景（mid shot / wide shot）与横向动态张力；即使是单人主体也应结合环境横向铺陈构图。',
  };
}

/** 按目标 NovelAI 模型家族生成对应的底层语法技能说明（供自适应预设与漫画编剧共用）。 */
function buildModelSyntaxGuidance(capabilities) {
  const family = capabilities?.family || 'v4.5';
  const label = capabilities?.label || 'NovelAI Diffusion';
  const maxChars = capabilities?.supportsCharacterPrompts ? capabilities.maxCharacters : 0;

  if (family === 'v5') {
    return [
      `## 当前目标模型语法规范：${label}（V5 混合语法）`,
      `- 角色通道上限：最多 ${maxChars} 个独立角色框（归一化坐标 0–1）。`,
      '- 混合表达策略：静态属性（身份、发色瞳色、服饰单品、镜头景别）使用精炼英文 Danbooru Tag（普通视觉词用空格分词如 `silver hair`，作品/规范角色名保留下划线如 `hatsune_miku`）；复杂动作、空间方位与多人互动可直接使用主语明确的简短英文自然语言从句（如 `turning back over her shoulder`, `resting her chin on folded arms`）。',
      '- 元素预算：整图（`scene` + 全部 `characters`）控制在约 45–110 个视觉元素，简单画面精炼，复杂群像充实，绝不堆砌同义词。',
      '- V5 原生特性：常规精细插画可在 `scene` 按需加入 `high complexity`（每图最多 1 个复杂度词）；局部半透明材质（薄纱、魔法、玻璃、火焰）可用 `alpha transparency`；仅在确需强调核心细节时少量使用 `1.2::tag::` 权重语法（禁用圆括号 `(tag:1.2)` 权重）。',
    ].join('\n');
  }

  if (family === 'v4.5' || family === 'v4') {
    return [
      `## 当前目标模型语法规范：${label}（V4.5 精炼 Tag 语法）`,
      `- 角色通道上限：最多 ${maxChars} 个独立角色框（坐标仅在角色偏离中心时生效）。`,
      '- 短 Tag 优先策略：静态外貌、服装与场景一律使用标准英文 Danbooru 短 Tag（视觉词用空格分词）；动态行为使用紧凑的英文分词短语（如 `holding umbrella`, `sitting on bench`, `looking back`），避免冗长复杂的从句。',
      '- 属性紧邻防串色：同一件衣物的「颜色 + 款式 + 材质细节 + 穿着状态」必须紧挨书写（如 `navy sailor collar, white pleated skirt`）。',
      '- 元素预算：整图控制在约 35–65 个精炼 Tag（`scene` 约 12–20 个，主要角色各 15–28 个）。权重仅在必要时使用 `{tag}` 或 `1.2::tag::`，禁用圆括号 `(tag:1.2)`。',
    ].join('\n');
  }

  return [
    `## 当前目标模型语法规范：${label}（V3 经典单通道纯 Tag 语法）`,
    '- 当前模型不支持独立多角色分框通道（编译器会将角色 Tag 按序内联进正向提示词）：请严格使用标准英文 Danbooru 短 Tag，禁止写英文自然语言长句，禁止使用 `source# / target#` 前缀；多角色特征请保持各自聚拢、减少易串色的复杂撞色描写。',
  ].join('\n');
}

/**
 * 构建运行时环境感知块（`<atelier_context>`）。
 * 让 LLM 真实看见当前画布比例、模型家族、工坊已选角色库人设/换装、精确参考图与图生图状态。
 */
function buildRuntimeContextBlock({
  capabilities,
  novai = {},
  studioCharacters = [],
  references = [],
  img2img = null,
  includeModelSyntax = true,
} = {}) {
  const lines = ['<atelier_context>'];
  const aspect = describeCanvasAspect(novai.width, novai.height);
  const maxChars = capabilities?.supportsCharacterPrompts ? capabilities.maxCharacters : 4;

  lines.push(`- 目标生图模型：${capabilities?.label || novai.model || 'NovelAI'}（单图最多支持 ${maxChars} 名角色）`);
  lines.push(`- 当前画布规格：${aspect.summary} —— ${aspect.guidance}`);

  // 全局控制与避让提示
  if (typeof novai.artistPrompt === 'string' && novai.artistPrompt.trim()) {
    lines.push('- 画风锚点已锁定：用户已配置固定画师串（Artist Prompt），请勿在输出中添加任何画师名或互相冲突的画风媒介词。');
  }
  if (novai.transparentBackground && capabilities?.supportsTransparentBackground) {
    lines.push('- 已开启 V5 透明背景抠图：请在 `scene` 包含 `transparent background`，背景保持干净脱离，不要描写复杂远景建筑或室内陈设。');
  }
  if (img2img && img2img.enabled !== false) {
    const strength = Number.isFinite(Number(img2img.strength)) ? Number(img2img.strength).toFixed(2) : '0.60';
    lines.push(`- 当前为图生图模式（Img2Img，重绘幅度 ${strength}）：请保持主体构图与姿态自然连贯，重点刻画画面光影、材质与神态细节。`);
  }

  const activeRefs = (Array.isArray(references) ? references : []).filter(
    (r) => r && r.enabled !== false,
  );
  const hasStyleRef = activeRefs.some((r) => r.mode === 'style' || r.mode === 'character&style');
  const hasManualOutfitRef = activeRefs.some((r) => r.mode === 'outfit' && !r._autoBound);
  const hasManualCharKeepOutfit = activeRefs.some(
    (r) =>
      (r.mode === 'character' || r.mode === 'character&style') &&
      r.preferSameOutfit !== false &&
      !r._autoBound,
  );

  if (hasStyleRef) {
    lines.push('- 已挂载画风精确参考图（Style Reference）：请勿输出 `watercolor`, `anime screencap`, `oil painting` 等画风流派词，交由参考图主导画风。');
  }
  if (hasManualOutfitRef || hasManualCharKeepOutfit) {
    lines.push('- 已挂载服装/保留原装精确参考图（Precise Reference）：角色服装款式将由参考图主导，请勿硬编码冲突的具体衣服款式与颜色，重点描写动作、神态与穿着状态。');
  }

  // 工坊已选出场角色清单
  const activeChars = (Array.isArray(studioCharacters) ? studioCharacters : []).filter(
    (c) => c && c.enabled !== false && (c.name || c.prompt || c.characterId),
  );
  if (activeChars.length > 0) {
    lines.push('- 工坊已锁定的出场角色（最高优先级）：');
    activeChars.forEach((ch, idx) => {
      const aliasNote =
        Array.isArray(ch.aliases) && ch.aliases.length
          ? `（别名：${ch.aliases.join(' / ')}）`
          : '';
      const centerNote =
        ch.center && Number.isFinite(Number(ch.center.x))
          ? `，预设站位 (${Number(ch.center.x).toFixed(2)}, ${Number(ch.center.y ?? 0.5).toFixed(2)})`
          : '';
      const lockedTags = ch.lockedBasePrompt || ch.prompt || '';
      const outfitRefNote = ch.hasOutfitReference
        ? '【已绑定服装精确参考图：切勿另编冲突衣服款式】'
        : '';
      lines.push(
        `  ${idx + 1}. 角色标准名「${ch.name}」${aliasNote}${centerNote}${lockedTags ? ` —— 系统已锁定基础特征：[${lockedTags}]` : ''} ${outfitRefNote}`.trim(),
      );
    });
    lines.push(
      '  ↳ 角色对齐铁律：上述角色出场时，`characters[].name` 必须严格填写其「角色标准名」（即便用户输入使用别名或“她/他/少女/主角”等代词指代，也必须归一到该标准名）；系统会自动注入其已锁定的固定外貌与选定服装，你在 `characters[].prompt` 中**只需编写本图的瞬时动作、表情、视线、互动与局部状态**，严禁重复或篡改既定发色/瞳色！',
    );
  }

  lines.push('</atelier_context>');

  if (!includeModelSyntax || !capabilities) {
    return lines.join('\n');
  }
  return `${buildModelSyntaxGuidance(capabilities)}\n\n${lines.join('\n')}`;
}

/**
 * 检测当前启用的提示词块是否已内嵌完整的输出格式契约，避免在 user 消息尾部重复追加冲突指令。
 */
function hasEmbeddedOutputContract(enabledBlocks = [], structuredOutput = false) {
  const combined = (Array.isArray(enabledBlocks) ? enabledBlocks : [])
    .filter((b) => b && b.enabled !== false && typeof b.content === 'string')
    .map((b) => b.content)
    .join('\n');
  if (!combined) return false;

  if (structuredOutput) {
    return (
      combined.includes('## 输出契约') &&
      combined.includes('"characters"') &&
      combined.includes('"scene"')
    );
  }
  return combined.includes('## 输出契约') && (combined.includes('TITLE:') || combined.includes('只输出一行'));
}

module.exports = {
  CREATIVE_SKILLS,
  listCreativeSkills,
  normalizeSkillIds,
  buildCreativeSkillsBlock,
  describeCanvasAspect,
  buildModelSyntaxGuidance,
  buildRuntimeContextBlock,
  hasEmbeddedOutputContract,
};
