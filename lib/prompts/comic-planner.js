'use strict';

const { buildModelSyntaxGuidance } = require('./skills');

/**
 * 漫画与分镜 AI 编剧提示词构造器（v3.0+）。
 *
 * 针对四种创作载体（手机竖屏条漫 webtoon / 四格小剧场 4koma / 黑白日漫分格页 manga / 自由分镜 storyboard）
 * 将用户的自然语言剧情拆解为可直接驱动 NovelAI 逐格生图 + 前端 Canvas 气泡排版的 JSON 分镜表。
 * 已接入模型家族语法自适应（V5 / V4.5 / V3）、source#/target#/mutual# 互动前缀与全局画风避让。
 */

const FORMAT_SPECS = {
  webtoon: {
    label: '手机竖屏彩漫（Webtoon 条漫）',
    defaultPanels: 4,
    panelRange: '3–6 格',
    pacingRule:
      '采用竖向滚动条漫节奏：第 1 格用环境建立镜或氛围切入，中间格用中近景展现人物互动与情绪递进，结尾格留出悬念或情绪定格。单人或双人近景优先选 portrait（竖格）或 tall（长竖），大场面全景选 landscape（横格）。',
  },
  '4koma': {
    label: '四格小剧场（4-Koma）',
    defaultPanels: 4,
    panelRange: '严格 4 格',
    pacingRule:
      '严格遵循四格漫画「起（铺垫情境）→ 承（发展互动）→ 转（意外转折/反差）→ 合（包袱落地/搞笑或温馨收尾）」节奏，必须输出恰好 4 格。画幅统一优先选 landscape（横格 1216×832）以适配经典四格画框。',
  },
  manga: {
    label: '黑白日漫分格页（Manga Page）',
    defaultPanels: 4,
    panelRange: '3–6 格',
    pacingRule:
      '按单页日本漫画分镜设计（阅读顺序从右到左、从上到下）：兼顾远景（wide shot）、对话中景（cowboy/upper body）与情绪大特写（close-up），构图讲究张力与黑白对比，适当运用漫画表现手法（如 dramatic shadows, speed lines, rim lighting），避免写冲突的炫彩颜色氛围词，且绝不要写 speech bubble 或 text。',
  },
  storyboard: {
    label: '自由插画分镜（Storyboard）',
    defaultPanels: 3,
    panelRange: '2–6 格',
    pacingRule:
      '像动画导演一样从剧本中提炼最具视觉表现力的关键帧瞬间，合理交替景别与机位角度，展现完整的叙事弧线。',
  },
};

function buildCastReferenceBlock(castCharacters = []) {
  if (!Array.isArray(castCharacters) || castCharacters.length === 0) {
    return '## 登场角色库\n未绑定预设角色。请自行根据剧情为每个出场角色设计统一、稳定的英文外貌与服装 tags，并在同一话的所有分镜格中保持该角色的发色、瞳色、发型与衣着完全一致！';
  }

  const lines = [
    '## 登场角色库（重要：出场角色必须严格复用以下标准 name——即使剧本用别名或“她/他”代词指代也须归一；固定外貌系统会自动补全，你在每格 characters[].prompt 中只需写该角色在本格的【动作姿势、表情、视线、source#/target# 互动与局部状态】）',
  ];
  for (const char of castCharacters) {
    const aliasText =
      Array.isArray(char.aliases) && char.aliases.length
        ? `（别名：${char.aliases.join(' / ')}）`
        : '';
    const outfits =
      Array.isArray(char.outfits) && char.outfits.length
        ? `；可选服装：${char.outfits.map((o) => `${o.name}(${o.tags})`).join(' / ')}`
        : '';
    const refHint =
      char.referenceAssetId && char.preferSameOutfit
        ? '【已绑保留服装参考图：勿另编冲突服装】'
        : '';
    lines.push(
      `- 角色标准名「${char.name}」${aliasText}（ID: ${char.id}）：${[char.gender, char.danbooruTag, char.appearance].filter(Boolean).join(', ')}${outfits} ${refHint}`.trim(),
    );
  }
  return lines.join('\n');
}

function buildComicPlannerMessages({
  synopsis,
  format = 'webtoon',
  panelCount = 0,
  sceneAnchor = '',
  styleTags = '',
  hasStyleReference = false,
  capabilities = null,
  castCharacters = [],
}) {
  const spec = FORMAT_SPECS[format] || FORMAT_SPECS.webtoon;
  const targetCountText =
    format === '4koma'
      ? '严格输出 4 格'
      : panelCount >= 1 && panelCount <= 12
        ? `严格输出 ${panelCount} 格`
        : `建议输出 ${spec.panelRange}`;

  const modelSyntax = capabilities
    ? buildModelSyntaxGuidance(capabilities)
    : buildModelSyntaxGuidance({
        family: 'v5',
        label: 'NovelAI V5',
        supportsCharacterPrompts: true,
        maxCharacters: 6,
      });

  const styleLines = [];
  if (typeof styleTags === 'string' && styleTags.trim()) {
    styleLines.push(
      `   - 全局画风底词已由编译器自动前置锁定为：\`${styleTags.trim()}\`，请勿在每格 \`scene\` 中重复书写或添加与之冲突的画风媒介词。`,
    );
  }
  if (hasStyleReference) {
    styleLines.push(
      '   - 本工程已挂载全局画风精确参考图（Style Reference），请专注于构图、动作与光影，不要在每格添加画风流派标签。',
    );
  }

  const systemContent = [
    `你是 NAI Atelier 的首席漫画分镜导演兼 NovelAI 视觉提示词架构师。请把用户提供的剧情/灵感拆解为一套完整的「${spec.label}」分镜脚本。`,
    '',
    '## 核心分镜与视觉原则',
    `1. 格数与节奏：${targetCountText}。${spec.pacingRule}`,
    '2. 画面与台词严格分离（铁律）：',
    '   - 发给生图引擎的 `scene` 与 `characters[].prompt` 只能包含纯粹的英文视觉标签/英文动作短语，**绝对禁止**写入 `speech bubble`、`text`、`comic`、`4koma`、`multiple views` 等多格或气泡标签（每一格都是独立渲染的干净无字单图，气泡由前端排版器后置合成）！',
    '   - 所有人物对白、内心独白、旁白一律放进该格的 `dialogues` 数组中（使用自然生动的中文）。',
    '3. 对话轴线、角色站位（`center` 0–1）与互动方向：',
    '   - 同一场双人对话中请保持摄影机轴线稳定：例如角色 A 站左侧 `{"x":0.32,"y":0.52}`，角色 B 站右侧 `{"x":0.68,"y":0.52}`，避免相邻格左右乱跳；单人特写居中或微偏（如 `0.44`）给台词气泡留出呼吸空间。',
    '   - 双人发生肢体接触或指向动作（递便当、拥抱、拍肩、对视）时，优先在各自角色 `prompt` 使用 `source#动作`（发起方）、`target#动作`（承受方）或 `mutual#动作`（双向，如 `mutual#eye contact`）锁定施受关系。',
    '4. 跨格场景与画风连续性：',
    sceneAnchor
      ? `   - 本话锁定固定场景锚点：\`${sceneAnchor}\`（系统会自动注入），请在此环境基础上补充每格具体的机位景别（close-up / upper body / cowboy shot / full body / wide shot / from above / from behind）、遮挡自洽与光影细节。`
      : '   - 同一地点内的多格分镜请在 `sceneAnchor` 提炼通用英文环境词，并在每格 `scene` 中补充具体机位景别与光影变化，避免背景每格突变。',
    ...styleLines,
    '',
    modelSyntax,
    '',
    buildCastReferenceBlock(castCharacters),
    '',
    '## JSON 输出契约',
    '只输出一个合法 JSON 对象，不要 Markdown 代码围栏，不要任何额外解释：',
    '{"title":"漫画标题（16字内）","sceneAnchor":"本话通用英文环境词","panels":[{"captionTitle":"第1格简短镜头名","shot":"景别如 close-up / upper body / cowboy shot / wide shot","aspect":"portrait | landscape | square | wide | tall","scene":"英文全局场景/镜头/光影 tags（不含具体角色外貌与气泡文字）","negative":"本格额外排除项，可空","characters":[{"name":"角色标准名","prompt":"英文 tags/短句：本格动作、表情、视线与互动（若未绑角色库则包含完整外貌服装）","uc":"角色局部负面（如被遮挡或脱去的配饰），可空","center":{"x":0.35,"y":0.5}}],"dialogues":[{"speaker":"说话人名（旁白留空）","text":"中文台词内容","kind":"speech | thought | narration | shout"}]}]}',
  ].join('\n');

  return [
    { role: 'system', content: systemContent },
    { role: 'user', content: String(synopsis || '').trim() },
  ];
}

module.exports = {
  FORMAT_SPECS,
  buildCastReferenceBlock,
  buildComicPlannerMessages,
};
