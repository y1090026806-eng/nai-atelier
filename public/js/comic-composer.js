/* ==========================================================================
   NAI Atelier v3.0 — Zero-Framework <canvas> 3-in-1 Manga / Webtoon Composer
   Supports Webtoon Scroll, 4-Koma Strip & B5 Manga Grids + CJK Vertical Text
   ========================================================================== */

import {
  state,
  api,
  on,
  emit,
  toast,
  escapeHtml,
  downloadDataUrl,
} from './api.js?v=3.0.1-3';
import { getActiveComic } from './comic-studio.js?v=3.0.1-3';

const imageCache = new Map(); // url -> HTMLImageElement
let selectedPanelIdx = 0;
let selectedBubbleRef = null; // { panelId, dlgId }
let borderColor = '#111118';
let bubbleMaxSpan = 190;

let renderedPanels = []; // [{ index, panel, x, y, w, h }]
let renderedBubbles = []; // [{ panel, panelRect, dlg, cx, cy, bw, bh, tx, ty }]
let saveTimers = new Map();

/* Fixed B5 Manga Page Normalized Grid Templates [x, y, w, h] in LTR ------- */

const B5_TEMPLATES = {
  'manga-4-classic': [
    [0.0, 0.0, 1.0, 0.27],
    [0.0, 0.29, 0.485, 0.36],
    [0.515, 0.29, 0.485, 0.36],
    [0.0, 0.67, 1.0, 0.33],
  ],
  'manga-4-action': [
    [0.0, 0.0, 0.54, 1.0],
    [0.57, 0.0, 0.43, 0.31],
    [0.57, 0.34, 0.43, 0.31],
    [0.57, 0.68, 0.43, 0.32],
  ],
  'manga-5-story': [
    [0.0, 0.0, 0.56, 0.31],
    [0.59, 0.0, 0.41, 0.31],
    [0.0, 0.335, 1.0, 0.31],
    [0.0, 0.67, 0.44, 0.33],
    [0.47, 0.67, 0.53, 0.33],
  ],
  'manga-6-grid': [
    [0.0, 0.0, 0.485, 0.315],
    [0.515, 0.0, 0.485, 0.315],
    [0.0, 0.34, 0.485, 0.315],
    [0.515, 0.34, 0.485, 0.315],
    [0.0, 0.68, 0.485, 0.32],
    [0.515, 0.68, 0.485, 0.32],
  ],
  'manga-3-wide': [
    [0.0, 0.0, 1.0, 0.315],
    [0.0, 0.342, 1.0, 0.315],
    [0.0, 0.685, 1.0, 0.315],
  ],
};

function getCachedImage(url) {
  if (!url) return null;
  if (imageCache.has(url)) {
    const cached = imageCache.get(url);
    return cached.complete && cached.naturalWidth > 0 ? cached : null;
  }
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.onload = () => requestAnimationFrame(() => drawComposerCanvas());
  img.src = url;
  imageCache.set(url, img);
  return null;
}

function scheduleSavePanel(comicId, panel) {
  const key = `panel:${panel.id}`;
  if (saveTimers.has(key)) clearTimeout(saveTimers.get(key));
  saveTimers.set(
    key,
    setTimeout(async () => {
      saveTimers.delete(key);
      try {
        const res = await api(
          'PATCH',
          `/api/comics/${encodeURIComponent(comicId)}/panels/${encodeURIComponent(panel.id)}`,
          {
            dialogues: panel.dialogues,
            viewport: panel.viewport,
          },
        );
        const idx = state.comics.findIndex((c) => c.id === comicId);
        if (idx >= 0) state.comics[idx] = res.comic;
      } catch {
        // silent background save
      }
    }, 420),
  );
}

function scheduleSaveComicLayout(comic) {
  const key = `comic:${comic.id}`;
  if (saveTimers.has(key)) clearTimeout(saveTimers.get(key));
  saveTimers.set(
    key,
    setTimeout(async () => {
      saveTimers.delete(key);
      try {
        const res = await api('POST', '/api/comics', comic);
        state.comics = res.comics || [];
      } catch {
        // silent background save
      }
    }, 450),
  );
}

/* Layout Computation ------------------------------------------------------ */

function computeLayoutGeometry(comic) {
  const panels = comic.panels || [];
  const W = Math.max(600, Math.min(2400, Number(comic.layout?.pageWidth) || 1200));
  const gap = Math.max(0, Number(comic.layout?.pageGap) ?? 24);
  const tpl = comic.layout?.templateId || 'webtoon-flow';
  const rtl = comic.readingDirection === 'rtl';

  const rects = [];
  let totalHeight = 1400;
  let titleBox = null;

  if (tpl === 'webtoon-flow') {
    const padX = Math.round(W * 0.045);
    const innerW = W - padX * 2;
    let curY = Math.max(36, gap);

    panels.forEach((p, idx) => {
      const ratio = (p.height || 1216) / Math.max(1, p.width || 832);
      const h = Math.round(innerW * Math.min(1.85, Math.max(0.55, ratio)));
      rects.push({ index: idx, panel: p, x: padX, y: curY, w: innerW, h });
      curY += h + Math.max(20, gap);
    });
    totalHeight = Math.max(900, curY + 24);
  } else if (tpl === '4koma-classic') {
    const padX = Math.round(W * 0.08);
    const innerW = W - padX * 2;
    const titleH = Math.round(W * 0.095);
    let curY = Math.round(W * 0.055);
    titleBox = { x: padX, y: curY, w: innerW, h: titleH, text: comic.title || '四格剧场' };
    curY += titleH + Math.max(18, gap);

    const panelH = Math.round(innerW * 0.68);
    const count = Math.max(1, panels.length);
    for (let i = 0; i < count; i += 1) {
      const p = panels[i];
      if (!p) break;
      rects.push({ index: i, panel: p, x: padX, y: curY, w: innerW, h: panelH });
      curY += panelH + gap;
    }
    totalHeight = Math.max(1100, curY + Math.round(W * 0.05));
  } else {
    const grid = B5_TEMPLATES[tpl] || B5_TEMPLATES['manga-4-classic'];
    const pad = Math.round(W * 0.055);
    const basePageH = Math.round(W * 1.42);
    const innerW = W - pad * 2;
    const innerH = basePageH - pad * 2;

    let maxBottom = pad + innerH;
    panels.forEach((p, idx) => {
      if (idx < grid.length) {
        let [nx, ny, nw, nh] = grid[idx];
        if (rtl) nx = 1 - nx - nw;
        // 将 gap 融合到归一化框中，使调整格间距立即生效
        const gx = (gap - 20) * 0.5;
        const x = Math.round(pad + nx * innerW + (nx > 0 ? gx : 0));
        const y = Math.round(pad + ny * innerH + (ny > 0 ? gx : 0));
        const w = Math.max(80, Math.round(nw * innerW - (nw < 1 ? gx : 0)));
        const h = Math.max(80, Math.round(nh * innerH - (nh < 1 ? gx : 0)));
        rects.push({ index: idx, panel: p, x, y, w, h });
      } else {
        // 超出单页固定格数的分镜顺延排在下方，绝不丢格
        const extraH = Math.round(innerW * 0.52);
        const y = maxBottom + gap;
        rects.push({ index: idx, panel: p, x: pad, y, w: innerW, h: extraH });
        maxBottom = y + extraH;
      }
    });
    totalHeight = maxBottom + pad;
  }

  return { width: W, height: totalHeight, rects, titleBox };
}

/* CJK Vertical & Horizontal Text Measurement & Drawing -------------------- */

const VERTICAL_PUNCT_MAP = {
  '「': '﹁',
  '」': '﹂',
  '『': '﹃',
  '』': '﹄',
  '（': '︵',
  '）': '︶',
  '(': '︵',
  ')': '︶',
  '【': '︻',
  '】': '︼',
  '《': '︽',
  '》': '︾',
  '〈': '︿',
  '〉': '﹀',
};

const ROTATE_90_CHARS = new Set(['—', '…', '～', '~', '-', '–', 'ー', '：', ':']);
const TOP_RIGHT_PUNCT = new Set(['，', '。', '、']);

function layoutVerticalColumns(text, maxCharsPerCol) {
  const paragraphs = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const columns = [];
  const limit = Math.max(2, maxCharsPerCol);
  for (const para of paragraphs) {
    if (!para) {
      columns.push([' ']);
      continue;
    }
    const chars = Array.from(para);
    for (let i = 0; i < chars.length; i += limit) {
      columns.push(chars.slice(i, i + limit));
    }
  }
  return columns.length ? columns : [[' ']];
}

function layoutHorizontalLines(ctx, text, maxLineWidth) {
  const paragraphs = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const lines = [];
  const maxW = Math.max(60, maxLineWidth);
  for (const para of paragraphs) {
    if (!para) {
      lines.push('');
      continue;
    }
    let current = '';
    for (const ch of Array.from(para)) {
      const test = current + ch;
      if (current && ctx.measureText(test).width > maxW) {
        lines.push(current);
        current = ch;
      } else {
        current = test;
      }
    }
    if (current) lines.push(current);
  }
  return lines.length ? lines : [''];
}

function measureAndDrawText(ctx, dlg, cx, cy, maxSpan, draw = true) {
  const fontSize = Math.max(14, Math.min(60, Number(dlg.fontSize) || 26));
  ctx.font = `700 ${fontSize}px "HarmonyOS Sans SC", "Microsoft YaHei UI", "PingFang SC", sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  if (dlg.vertical) {
    const cellH = Math.round(fontSize * 1.14);
    const colW = Math.round(fontSize * 1.32);
    const maxChars = Math.max(3, Math.floor(maxSpan / cellH));
    const cols = layoutVerticalColumns(dlg.text, maxChars);
    const maxColLen = Math.max(...cols.map((c) => c.length));
    const textW = cols.length * colW;
    const textH = maxColLen * cellH;

    if (draw) {
      ctx.fillStyle = '#111118';
      // 传统中日漫竖排：第一列在最右，向左递增列
      const startRightX = cx + textW / 2 - colW / 2;
      const startTopY = cy - textH / 2 + cellH / 2;

      cols.forEach((col, colIdx) => {
        const x = startRightX - colIdx * colW;
        col.forEach((rawCh, rowIdx) => {
          const y = startTopY + rowIdx * cellH;
          const mapped = VERTICAL_PUNCT_MAP[rawCh] || rawCh;
          if (ROTATE_90_CHARS.has(mapped)) {
            ctx.save();
            ctx.translate(x, y);
            ctx.rotate(Math.PI / 2);
            ctx.fillText(mapped, 0, 0);
            ctx.restore();
          } else if (TOP_RIGHT_PUNCT.has(mapped)) {
            ctx.fillText(mapped, x + fontSize * 0.28, y - fontSize * 0.22);
          } else {
            ctx.fillText(mapped, x, y);
          }
        });
      });
    }
    return { textW, textH };
  }

  const lines = layoutHorizontalLines(ctx, dlg.text, maxSpan);
  const lineH = Math.round(fontSize * 1.32);
  let maxLineW = fontSize * 2;
  for (const l of lines) {
    maxLineW = Math.max(maxLineW, ctx.measureText(l).width);
  }
  const textW = Math.ceil(maxLineW);
  const textH = lines.length * lineH;

  if (draw) {
    ctx.fillStyle = '#111118';
    const startY = cy - textH / 2 + lineH / 2;
    lines.forEach((l, idx) => {
      ctx.fillText(l, cx, startY + idx * lineH);
    });
  }
  return { textW, textH };
}

/* Speech Bubble Shape Renderers ------------------------------------------- */

function getComposerThemeColors() {
  const styles = getComputedStyle(document.documentElement);
  return {
    bg: styles.getPropertyValue('--bg-mantle').trim() || '#201914',
    text: styles.getPropertyValue('--text-sub').trim() || '#c4b29d',
    accent: styles.getPropertyValue('--accent-primary').trim() || '#d6a36c',
  };
}

function drawSpeechBubble(ctx, item, isSelected, showHandles) {
  const { dlg, cx, cy, bw, bh, tx, ty } = item;
  const rx = bw / 2;
  const ry = bh / 2;
  const kind = dlg.kind || 'speech';
  const themeColors = isSelected && showHandles ? getComposerThemeColors() : null;

  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.fillStyle = '#ffffff';
  ctx.strokeStyle = themeColors ? themeColors.accent : '#111118';
  ctx.lineWidth = isSelected && showHandles ? 3.5 : 2.6;

  if (kind === 'narration') {
    const x = cx - rx;
    const y = cy - ry;
    ctx.fillRect(x, y, bw, bh);
    ctx.strokeRect(x, y, bw, bh);
    ctx.lineWidth = 1.1;
    ctx.strokeRect(x + 4, y + 4, Math.max(4, bw - 8), Math.max(4, bh - 8));
  } else if (kind === 'shout') {
    const spikes = 22;
    ctx.beginPath();
    for (let i = 0; i < spikes * 2; i += 1) {
      const angle = (i * Math.PI) / spikes;
      const mult = i % 2 === 0 ? 1.24 : 0.94;
      const px = cx + Math.cos(angle) * rx * mult;
      const py = cy + Math.sin(angle) * ry * mult;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  } else if (kind === 'thought') {
    // 泡泡轨迹指向尾巴
    const steps = [0.45, 0.72, 0.93];
    const radii = [8, 5.5, 3.5];
    steps.forEach((t, idx) => {
      const dx = cx + (tx - cx) * t;
      const dy = cy + (ty - cy) * t;
      ctx.beginPath();
      ctx.arc(dx, dy, radii[idx], 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    });

    // 云朵扇形外轮廓
    const bumps = 14;
    ctx.beginPath();
    for (let i = 0; i < bumps; i += 1) {
      const a1 = (i / bumps) * Math.PI * 2;
      const a2 = ((i + 1) / bumps) * Math.PI * 2;
      const am = (a1 + a2) / 2;
      const x2 = cx + Math.cos(a2) * rx;
      const y2 = cy + Math.sin(a2) * ry;
      const xm = cx + Math.cos(am) * (rx + 12);
      const ym = cy + Math.sin(am) * (ry + 12);
      if (i === 0) ctx.moveTo(cx + Math.cos(a1) * rx, cy + Math.sin(a1) * ry);
      ctx.quadraticCurveTo(xm, ym, x2, y2);
    }
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  } else {
    // 标准椭圆漫画对白泡 + 无缝融合指向尾巴
    const angle = Math.atan2(ty - cy, tx - cx);
    const spread = 0.22;
    const b1x = cx + Math.cos(angle - spread) * (rx * 0.72);
    const b1y = cy + Math.sin(angle - spread) * (ry * 0.72);
    const b2x = cx + Math.cos(angle + spread) * (rx * 0.72);
    const b2y = cy + Math.sin(angle + spread) * (ry * 0.72);

    // 1. 先描边尾巴与椭圆
    ctx.beginPath();
    ctx.moveTo(b1x, b1y);
    ctx.lineTo(tx, ty);
    ctx.lineTo(b2x, b2y);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    ctx.beginPath();
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // 2. 抹掉尾巴根部跨过椭圆线的内侧黑线，实现一体漫画气泡
    ctx.beginPath();
    ctx.moveTo(b1x, b1y);
    ctx.lineTo((tx + cx * 2) / 3, (ty + cy * 2) / 3);
    ctx.lineTo(b2x, b2y);
    ctx.closePath();
    ctx.fill();
  }

  // 绘制文字
  measureAndDrawText(ctx, dlg, cx, cy, bubbleMaxSpan, true);

  // 编辑态尾巴拖拽橙色锚点
  if (showHandles && isSelected && (kind === 'speech' || kind === 'thought')) {
    ctx.beginPath();
    ctx.arc(tx, ty, 7, 0, Math.PI * 2);
    ctx.fillStyle = '#f97316';
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();
  }

  ctx.restore();
}

/* Master Canvas Render Pass ----------------------------------------------- */

export function drawComposerCanvas({ showHandles = true } = {}) {
  const canvas = document.getElementById('comic-composer-canvas');
  const comic = getActiveComic();
  if (!canvas) return;
  const ctx = canvas.getContext('2d');

  if (!comic) {
    const themeColors = getComposerThemeColors();
    canvas.width = 1000;
    canvas.height = 700;
    ctx.fillStyle = themeColors.bg;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = themeColors.text;
    ctx.font = '600 22px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('请先在左侧新建或拆解一部漫画分镜工程', canvas.width / 2, canvas.height / 2);
    return;
  }

  const geo = computeLayoutGeometry(comic);
  canvas.width = geo.width;
  canvas.height = geo.height;
  renderedPanels = geo.rects;
  renderedBubbles = [];

  // 1. 页面纸张底色
  ctx.fillStyle = comic.layout?.bgColor || '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  const bWidth = Number(comic.layout?.borderWidth) ?? 4;

  // 2. 四格顶部标题栏（若有）
  if (geo.titleBox) {
    const tb = geo.titleBox;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(tb.x, tb.y, tb.w, tb.h);
    if (bWidth > 0) {
      ctx.lineWidth = bWidth;
      ctx.strokeStyle = borderColor;
      ctx.strokeRect(tb.x, tb.y, tb.w, tb.h);
    }
    ctx.fillStyle = '#111118';
    ctx.font = `800 ${Math.round(tb.h * 0.44)}px "HarmonyOS Sans SC", "Microsoft YaHei UI", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(tb.text, tb.x + tb.w / 2, tb.y + tb.h / 2);
  }

  // 3. 逐格绘制裁切图像与漫画框线
  for (const r of renderedPanels) {
    const { panel, x, y, w, h, index } = r;
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.clip();

    ctx.fillStyle = '#f1f3f9';
    ctx.fillRect(x, y, w, h);

    const histItem = panel.selectedImageId
      ? state.history.find((i) => i.id === panel.selectedImageId)
      : null;
    const img = histItem ? getCachedImage(histItem.url) : null;

    if (img) {
      const iw = img.naturalWidth || img.width;
      const ih = img.naturalHeight || img.height;
      const baseScale = Math.max(w / iw, h / ih);
      const userZoom = Number(panel.viewport?.scale) || 1;
      const dw = iw * baseScale * userZoom;
      const dh = ih * baseScale * userZoom;
      const ox = (Number(panel.viewport?.offsetX) || 0) * w * 0.6;
      const oy = (Number(panel.viewport?.offsetY) || 0) * h * 0.6;
      const dx = x + (w - dw) / 2 + ox;
      const dy = y + (h - dh) / 2 + oy;
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, dx, dy, dw, dh);
    } else {
      ctx.fillStyle = '#6b7280';
      ctx.font = '600 22px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(`#${index + 1} ${panel.captionTitle || '待生图'}`, x + w / 2, y + h / 2);
    }
    ctx.restore();

    if (bWidth > 0) {
      ctx.save();
      ctx.lineWidth = bWidth;
      ctx.strokeStyle = borderColor;
      ctx.strokeRect(x, y, w, h);
      ctx.restore();
    }

    if (showHandles && index === selectedPanelIdx) {
      const themeColors = getComposerThemeColors();
      ctx.save();
      ctx.lineWidth = 2;
      ctx.setLineDash([8, 6]);
      ctx.strokeStyle = themeColors.accent;
      ctx.strokeRect(x - 3, y - 3, w + 6, h + 6);
      ctx.restore();
    }
  }

  // 4. 在所有画格顶层绘制全部对白气泡（允许气泡略微压框破格，极具真实日漫冲击力！）
  for (const r of renderedPanels) {
    const { panel, x, y, w, h } = r;
    for (const dlg of panel.dialogues || []) {
      if (!dlg.text) continue;
      const cx = x + (Number(dlg.x) || 0.5) * w;
      const cy = y + (Number(dlg.y) || 0.25) * h;
      const tx = x + (Number(dlg.tailX) || 0.5) * w;
      const ty = y + (Number(dlg.tailY) || 0.42) * h;

      const { textW, textH } = measureAndDrawText(ctx, dlg, cx, cy, bubbleMaxSpan, false);
      const padX = dlg.kind === 'narration' ? 26 : dlg.vertical ? 36 : 42;
      const padY = dlg.kind === 'narration' ? 22 : dlg.vertical ? 42 : 34;
      const bw = Math.max(68, textW + padX);
      const bh = Math.max(56, textH + padY);

      const item = { panel, panelRect: r, dlg, cx, cy, bw, bh, tx, ty };
      renderedBubbles.push(item);

      const isSelected =
        selectedBubbleRef &&
        selectedBubbleRef.panelId === panel.id &&
        selectedBubbleRef.dlgId === dlg.id;
      drawSpeechBubble(ctx, item, isSelected, showHandles);
    }
  }
}

/* Composer Sidebar Controls & Bubble Inspector ---------------------------- */

function syncComposerSidebar(comic) {
  if (!comic) return;
  const tplEl = document.getElementById('comp-layout-template');
  const dirEl = document.getElementById('comp-reading-dir');
  const wEl = document.getElementById('comp-page-width');
  const gapEl = document.getElementById('comp-gutter');
  const bwEl = document.getElementById('comp-border-width');
  const bgEl = document.getElementById('comp-bg-color');

  if (tplEl && Array.from(tplEl.options).some((o) => o.value === comic.layout?.templateId)) {
    tplEl.value = comic.layout.templateId;
  }
  if (dirEl) dirEl.value = comic.readingDirection || 'ltr';
  if (wEl) wEl.value = String(comic.layout?.pageWidth || 1200);
  if (gapEl) gapEl.value = String(comic.layout?.pageGap ?? 24);
  if (bwEl) bwEl.value = String(comic.layout?.borderWidth ?? 4);
  if (bgEl && comic.layout?.bgColor) bgEl.value = comic.layout.bgColor;

  if (selectedPanelIdx >= (comic.panels?.length || 0)) selectedPanelIdx = 0;
  updateSelectedPanelInspector(comic);
  renderBubbleListSidebar(comic);
}

function updateSelectedPanelInspector(comic) {
  const lbl = document.getElementById('comp-selected-panel-label');
  const zoomEl = document.getElementById('comp-panel-zoom');
  const zoomVal = document.getElementById('comp-panel-zoom-val');
  const p = comic?.panels?.[selectedPanelIdx];
  if (lbl) lbl.textContent = p ? `第 ${selectedPanelIdx + 1} 格` : '未选择';
  if (p && zoomEl && zoomVal) {
    const z = Number(p.viewport?.scale) || 1;
    zoomEl.value = String(z);
    zoomVal.textContent = `${z.toFixed(2)}×`;
  }
}

function getSelectedBubbleTuple(comic) {
  if (!comic || !selectedBubbleRef) return null;
  const panel = (comic.panels || []).find((p) => p.id === selectedBubbleRef.panelId);
  const dlg = panel?.dialogues?.find((d) => d.id === selectedBubbleRef.dlgId);
  if (!panel || !dlg) return null;
  return { panel, dlg };
}

function renderBubbleListSidebar(comic) {
  const listEl = document.getElementById('comp-bubble-list');
  const editorEl = document.getElementById('comp-bubble-editor');
  if (!listEl || !editorEl) return;

  const all = [];
  (comic?.panels || []).forEach((p, pIdx) => {
    (p.dialogues || []).forEach((d) => {
      all.push({ panel: p, pIdx, dlg: d });
    });
  });

  if (all.length === 0) {
    listEl.innerHTML = `<p class="help-text">当前尚无台词气泡。可点击右上角「+ 气泡」新增，或在剧本台由 AI 自动拆解台词。</p>`;
    editorEl.hidden = true;
    return;
  }

  if (!getSelectedBubbleTuple(comic)) {
    selectedBubbleRef = { panelId: all[0].panel.id, dlgId: all[0].dlg.id };
  }

  listEl.innerHTML = all
    .map(({ panel, pIdx, dlg }) => {
      const active =
        selectedBubbleRef?.panelId === panel.id && selectedBubbleRef?.dlgId === dlg.id;
      return `
        <button
          type="button"
          class="comic-project-item ${active ? 'is-active' : ''}"
          data-pick-bubble="${escapeHtml(dlg.id)}"
          data-bubble-panel="${escapeHtml(panel.id)}"
        >
          <div class="inline-group" style="justify-content: space-between; width: 100%;">
            <span class="badge">#${pIdx + 1} 格 · ${escapeHtml(dlg.speaker || dlg.kind)}</span>
            <span class="help-text">${dlg.vertical ? '竖排' : '横排'}</span>
          </div>
          <span style="font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; width: 100%;">
            ${escapeHtml(dlg.text)}
          </span>
        </button>
      `;
    })
    .join('');

  populateBubbleInspector(comic);
}

function populateBubbleInspector(comic) {
  const editorEl = document.getElementById('comp-bubble-editor');
  const tuple = getSelectedBubbleTuple(comic);
  if (!editorEl) return;
  if (!tuple) {
    editorEl.hidden = true;
    return;
  }
  editorEl.hidden = false;
  const { dlg } = tuple;
  document.getElementById('comp-bubble-text').value = dlg.text || '';
  document.getElementById('comp-bubble-style').value = dlg.kind || 'speech';
  document.getElementById('comp-bubble-vertical').checked = Boolean(dlg.vertical);
  document.getElementById('comp-bubble-fontsize').value = String(dlg.fontSize || 26);
  document.getElementById('comp-bubble-fontsize-val').textContent = `${dlg.fontSize || 26}px`;
  document.getElementById('comp-bubble-width').value = String(bubbleMaxSpan);
  document.getElementById('comp-bubble-width-val').textContent = `${bubbleMaxSpan}px`;
}

/* Canvas Pointer Interaction (Drag Bubble / Tail / Pan Image / Wheel Zoom) */

function canvasPointFromEvent(canvas, e) {
  const rect = canvas.getBoundingClientRect();
  const scaleX = canvas.width / Math.max(1, rect.width);
  const scaleY = canvas.height / Math.max(1, rect.height);
  return {
    x: (e.clientX - rect.left) * scaleX,
    y: (e.clientY - rect.top) * scaleY,
  };
}

export function initComicComposer() {
  const canvas = document.getElementById('comic-composer-canvas');

  on('composer:activated', (comic) => {
    syncComposerSidebar(comic);
    drawComposerCanvas();
  });

  on('comic:active-changed', (comic) => {
    if (!document.getElementById('comic-pane-composer')?.hidden) {
      syncComposerSidebar(comic);
      drawComposerCanvas();
    }
  });

  on('state:history', () => {
    if (!document.getElementById('comic-pane-composer')?.hidden) {
      drawComposerCanvas();
    }
  });

  on('theme:changed', () => {
    if (!document.getElementById('comic-pane-composer')?.hidden) {
      drawComposerCanvas();
    }
  });

  // Layout controls
  const onLayoutInput = () => {
    const comic = getActiveComic();
    if (!comic) return;
    comic.readingDirection = document.getElementById('comp-reading-dir').value;
    comic.layout = {
      ...comic.layout,
      templateId: document.getElementById('comp-layout-template').value,
      pageWidth: Number(document.getElementById('comp-page-width').value) || 1200,
      pageGap: Number(document.getElementById('comp-gutter').value) ?? 24,
      borderWidth: Number(document.getElementById('comp-border-width').value) ?? 4,
      bgColor: document.getElementById('comp-bg-color').value || '#ffffff',
    };
    borderColor = document.getElementById('comp-border-color').value || '#111118';
    drawComposerCanvas();
    scheduleSaveComicLayout(comic);
  };

  for (const id of [
    'comp-layout-template',
    'comp-reading-dir',
    'comp-page-width',
    'comp-gutter',
    'comp-border-width',
    'comp-bg-color',
    'comp-border-color',
  ]) {
    document.getElementById(id)?.addEventListener('input', onLayoutInput);
  }

  // Selected panel crop zoom & reset
  document.getElementById('comp-panel-zoom')?.addEventListener('input', (e) => {
    const comic = getActiveComic();
    const p = comic?.panels?.[selectedPanelIdx];
    if (!p) return;
    p.viewport = p.viewport || { scale: 1, offsetX: 0, offsetY: 0 };
    p.viewport.scale = Number(e.target.value) || 1;
    document.getElementById('comp-panel-zoom-val').textContent = `${p.viewport.scale.toFixed(2)}×`;
    drawComposerCanvas();
    scheduleSavePanel(comic.id, p);
  });

  document.getElementById('btn-reset-panel-crop')?.addEventListener('click', () => {
    const comic = getActiveComic();
    const p = comic?.panels?.[selectedPanelIdx];
    if (!p) return;
    p.viewport = { scale: 1, offsetX: 0, offsetY: 0 };
    updateSelectedPanelInspector(comic);
    drawComposerCanvas();
    scheduleSavePanel(comic.id, p);
  });

  // Bubble list & inspector events
  document.getElementById('comp-bubble-list')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-pick-bubble]');
    if (!btn) return;
    const comic = getActiveComic();
    selectedBubbleRef = {
      panelId: btn.dataset.bubblePanel,
      dlgId: btn.dataset.pickBubble,
    };
    renderBubbleListSidebar(comic);
    drawComposerCanvas();
  });

  document.getElementById('btn-add-bubble')?.addEventListener('click', () => {
    const comic = getActiveComic();
    const p = comic?.panels?.[selectedPanelIdx] || comic?.panels?.[0];
    if (!comic || !p) {
      toast('请先在分镜台创建至少 1 个画格。', 'warn');
      return;
    }
    const newDlg = {
      id: `dlg-${Date.now()}`,
      speaker: '',
      text: '输入台词…',
      kind: 'speech',
      vertical: comic.format === 'manga',
      x: 0.25 + ((p.dialogues?.length || 0) % 2) * 0.48,
      y: 0.22,
      tailX: 0.45,
      tailY: 0.42,
      fontSize: 26,
    };
    p.dialogues = p.dialogues || [];
    p.dialogues.push(newDlg);
    selectedBubbleRef = { panelId: p.id, dlgId: newDlg.id };
    renderBubbleListSidebar(comic);
    drawComposerCanvas();
    scheduleSavePanel(comic.id, p);
  });

  document.getElementById('btn-sync-bubbles-from-script')?.addEventListener('click', () => {
    const comic = getActiveComic();
    if (!comic) return;
    const defaultVert = comic.format === 'manga';
    (comic.panels || []).forEach((p) => {
      (p.dialogues || []).forEach((d, idx) => {
        d.vertical = defaultVert;
        d.x = comic.readingDirection === 'rtl' ? 0.78 - (idx % 2) * 0.54 : 0.22 + (idx % 2) * 0.54;
        d.y = 0.2 + Math.floor(idx / 2) * 0.35;
        d.tailX = 0.5;
        d.tailY = Math.min(0.88, d.y + 0.18);
      });
      scheduleSavePanel(comic.id, p);
    });
    renderBubbleListSidebar(comic);
    drawComposerCanvas();
    toast('已按阅读顺序重新排布全部剧本台词气泡。', 'success');
  });

  const onBubbleEdit = () => {
    const comic = getActiveComic();
    const tuple = getSelectedBubbleTuple(comic);
    if (!tuple) return;
    const { panel, dlg } = tuple;
    dlg.text = document.getElementById('comp-bubble-text').value || ' ';
    dlg.kind = document.getElementById('comp-bubble-style').value;
    dlg.vertical = document.getElementById('comp-bubble-vertical').checked;
    dlg.fontSize = Number(document.getElementById('comp-bubble-fontsize').value) || 26;
    document.getElementById('comp-bubble-fontsize-val').textContent = `${dlg.fontSize}px`;
    bubbleMaxSpan = Number(document.getElementById('comp-bubble-width').value) || 190;
    document.getElementById('comp-bubble-width-val').textContent = `${bubbleMaxSpan}px`;
    drawComposerCanvas();
    scheduleSavePanel(comic.id, panel);
  };

  for (const id of [
    'comp-bubble-text',
    'comp-bubble-style',
    'comp-bubble-vertical',
    'comp-bubble-fontsize',
    'comp-bubble-width',
  ]) {
    document.getElementById(id)?.addEventListener('input', onBubbleEdit);
  }

  document.getElementById('btn-reset-bubble-tail')?.addEventListener('click', () => {
    const comic = getActiveComic();
    const tuple = getSelectedBubbleTuple(comic);
    if (!tuple) return;
    tuple.dlg.tailX = tuple.dlg.x;
    tuple.dlg.tailY = Math.min(0.94, (tuple.dlg.y || 0.25) + 0.18);
    drawComposerCanvas();
    scheduleSavePanel(comic.id, tuple.panel);
  });

  document.getElementById('btn-delete-bubble')?.addEventListener('click', () => {
    const comic = getActiveComic();
    const tuple = getSelectedBubbleTuple(comic);
    if (!tuple) return;
    tuple.panel.dialogues = tuple.panel.dialogues.filter((d) => d.id !== tuple.dlg.id);
    selectedBubbleRef = null;
    renderBubbleListSidebar(comic);
    drawComposerCanvas();
    scheduleSavePanel(comic.id, tuple.panel);
  });

  // Canvas Pointer Drag & Wheel Zoom
  if (canvas) {
    canvas.addEventListener('pointerdown', (e) => {
      const comic = getActiveComic();
      if (!comic) return;
      const pt = canvasPointFromEvent(canvas, e);

      // 1. 优先命中当前选中气泡的橙色尾巴尖端
      for (let i = renderedBubbles.length - 1; i >= 0; i -= 1) {
        const b = renderedBubbles[i];
        const isSel =
          selectedBubbleRef?.panelId === b.panel.id && selectedBubbleRef?.dlgId === b.dlg.id;
        if (isSel && Math.hypot(pt.x - b.tx, pt.y - b.ty) <= 18) {
          canvas.setPointerCapture(e.pointerId);
          const onMove = (ev) => {
            const p = canvasPointFromEvent(canvas, ev);
            b.dlg.tailX = Math.max(0.02, Math.min(0.98, (p.x - b.panelRect.x) / b.panelRect.w));
            b.dlg.tailY = Math.max(0.02, Math.min(0.98, (p.y - b.panelRect.y) / b.panelRect.h));
            drawComposerCanvas();
          };
          const onUp = (ev) => {
            canvas.releasePointerCapture(ev.pointerId);
            canvas.removeEventListener('pointermove', onMove);
            canvas.removeEventListener('pointerup', onUp);
            scheduleSavePanel(comic.id, b.panel);
          };
          canvas.addEventListener('pointermove', onMove);
          canvas.addEventListener('pointerup', onUp);
          return;
        }
      }

      // 2. 命中任意对白气泡主体 -> 选中并拖拽平移
      for (let i = renderedBubbles.length - 1; i >= 0; i -= 1) {
        const b = renderedBubbles[i];
        if (
          Math.abs(pt.x - b.cx) <= b.bw / 2 + 8 &&
          Math.abs(pt.y - b.cy) <= b.bh / 2 + 8
        ) {
          selectedBubbleRef = { panelId: b.panel.id, dlgId: b.dlg.id };
          selectedPanelIdx = b.panelRect.index;
          updateSelectedPanelInspector(comic);
          renderBubbleListSidebar(comic);
          drawComposerCanvas();

          const dx0 = pt.x - b.cx;
          const dy0 = pt.y - b.cy;
          const tailOffsetX = (b.dlg.tailX ?? b.dlg.x) - b.dlg.x;
          const tailOffsetY = (b.dlg.tailY ?? b.dlg.y + 0.18) - b.dlg.y;

          canvas.setPointerCapture(e.pointerId);
          const onMove = (ev) => {
            const p = canvasPointFromEvent(canvas, ev);
            const nx = Math.max(0.04, Math.min(0.96, (p.x - dx0 - b.panelRect.x) / b.panelRect.w));
            const ny = Math.max(0.04, Math.min(0.96, (p.y - dy0 - b.panelRect.y) / b.panelRect.h));
            b.dlg.x = nx;
            b.dlg.y = ny;
            b.dlg.tailX = Math.max(0.02, Math.min(0.98, nx + tailOffsetX));
            b.dlg.tailY = Math.max(0.02, Math.min(0.98, ny + tailOffsetY));
            drawComposerCanvas();
          };
          const onUp = (ev) => {
            canvas.releasePointerCapture(ev.pointerId);
            canvas.removeEventListener('pointermove', onMove);
            canvas.removeEventListener('pointerup', onUp);
            scheduleSavePanel(comic.id, b.panel);
          };
          canvas.addEventListener('pointermove', onMove);
          canvas.addEventListener('pointerup', onUp);
          return;
        }
      }

      // 3. 命中分镜画格 -> 选中并平移取景构图
      const hitPanel = renderedPanels.find(
        (r) => pt.x >= r.x && pt.x <= r.x + r.w && pt.y >= r.y && pt.y <= r.y + r.h,
      );
      if (hitPanel) {
        selectedPanelIdx = hitPanel.index;
        updateSelectedPanelInspector(comic);
        drawComposerCanvas();

        const p = hitPanel.panel;
        p.viewport = p.viewport || { scale: 1, offsetX: 0, offsetY: 0 };
        const startOx = p.viewport.offsetX || 0;
        const startOy = p.viewport.offsetY || 0;

        canvas.setPointerCapture(e.pointerId);
        const onMove = (ev) => {
          const cur = canvasPointFromEvent(canvas, ev);
          p.viewport.offsetX = Math.max(
            -1,
            Math.min(1, startOx + (cur.x - pt.x) / (hitPanel.w * 0.6)),
          );
          p.viewport.offsetY = Math.max(
            -1,
            Math.min(1, startOy + (cur.y - pt.y) / (hitPanel.h * 0.6)),
          );
          drawComposerCanvas();
        };
        const onUp = (ev) => {
          canvas.releasePointerCapture(ev.pointerId);
          canvas.removeEventListener('pointermove', onMove);
          canvas.removeEventListener('pointerup', onUp);
          scheduleSavePanel(comic.id, p);
        };
        canvas.addEventListener('pointermove', onMove);
        canvas.addEventListener('pointerup', onUp);
      }
    });

    canvas.addEventListener(
      'wheel',
      (e) => {
        const comic = getActiveComic();
        if (!comic) return;
        const pt = canvasPointFromEvent(canvas, e);
        const hitPanel = renderedPanels.find(
          (r) => pt.x >= r.x && pt.x <= r.x + r.w && pt.y >= r.y && pt.y <= r.y + r.h,
        );
        if (!hitPanel) return;
        e.preventDefault();
        selectedPanelIdx = hitPanel.index;
        const p = hitPanel.panel;
        p.viewport = p.viewport || { scale: 1, offsetX: 0, offsetY: 0 };
        const delta = e.deltaY < 0 ? 0.06 : -0.06;
        p.viewport.scale = Math.max(0.5, Math.min(2.6, Math.round((p.viewport.scale + delta) * 100) / 100));
        updateSelectedPanelInspector(comic);
        drawComposerCanvas();
        scheduleSavePanel(comic.id, p);
      },
      { passive: false },
    );
  }

  // High-res PNG Export (Download & Save to Gallery)
  const renderCleanExportDataUrl = () => {
    drawComposerCanvas({ showHandles: false });
    const dataUrl = canvas.toDataURL('image/png');
    drawComposerCanvas({ showHandles: true });
    return dataUrl;
  };

  document.getElementById('btn-download-composed-png')?.addEventListener('click', () => {
    const comic = getActiveComic();
    if (!comic || !canvas) return;
    const dataUrl = renderCleanExportDataUrl();
    const safeName = (comic.title || 'comic').replace(/[\\/:*?"<>|]+/g, '_');
    downloadDataUrl(dataUrl, `${safeName}-${Date.now()}.png`);
    toast('高清成漫 PNG 已导出下载！', 'success');
  });

  document.getElementById('btn-archive-composed-gallery')?.addEventListener('click', async (e) => {
    const comic = getActiveComic();
    if (!comic || !canvas) return;
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const dataUrl = renderCleanExportDataUrl();
      const albumId = document.getElementById('comic-target-album')?.value || null;
      const res = await api('POST', `/api/comics/${encodeURIComponent(comic.id)}/export`, {
        imageBase64: dataUrl,
        albumId,
        width: canvas.width,
        height: canvas.height,
      });
      const idx = state.comics.findIndex((c) => c.id === comic.id);
      if (idx >= 0) state.comics[idx] = res.comic;
      emit('gallery:reload');
      toast('成品漫画已归档存入资产画廊！', 'success');
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });
}
