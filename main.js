'use strict';

/*
 * Inline Kanban —— 在普通 Markdown 笔记内渲染看板（兼容 obsidian-kanban 数据格式）
 *
 * 设计原则：
 * 1. 文件永远是纯 md，数据就是代码块里的那几行文本；
 * 2. 任何操作（勾选 / 改字 / 拖拽 / 增删）都只重写代码块内部的行区间，不碰文件的其它部分；
 * 3. 不做 DOM 缓存，每次渲染都从源码重新解析，避免状态漂移。
 */

const { Plugin, PluginSettingTab, Setting, MarkdownRenderer, TFile, Notice, MarkdownView } = require('obsidian');

const LANE_RE = /^##[ \t]+(.*?)[ \t]*$/;
const CARD_RE = /^([-*+])[ \t]+\[(.)\][ \t]*(.*)$/;
const BULLET_RE = /^([-*+])[ \t]+(.*)$/;
const INDENT_RE = /^[ \t]/;
const LIMIT_RE = /^(.*?)[ \t]*\((\d+)\)$/;
const SUB_TASK_RE = /^([ \t]*)[-*+][ \t]+\[(.)\][ \t]*(.*)$/;
const SUB_BULLET_RE = /^([ \t]*)[-*+][ \t]+(.*)$/;

const TAB_SIZE = 4;

const DATE_RES = [
  /@\{(\d{4}-\d{2}-\d{2})\}/,
  /\[due::\s*(\d{4}-\d{2}-\d{2})\]/,
  /📅\s*(\d{4}-\d{2}-\d{2})/,
];

const TAG_RE = /(^|[\s(（])#([^\s#)\]），。、]+)/g;

const DEFAULT_SETTINGS = {
  showCardCheckbox: true,
  hideCardCounts: false,
  listWidth: 272,
  prependNewCards: false,
  newLineTrigger: 'shift',
  moveTagsToFooter: false,
  indentUnit: 'auto',
};

/* ---------------------------------------------------------------- 解析 */

function isFence(line) {
  return /^[ \t]{0,3}(`{3,}|~{3,})/.test(line || '');
}

/* ------------------------------------------------------- 缩进度量与规范化 */

/** 行首空白字符串 */
function leading(str) {
  return (String(str || '').match(/^[ \t]*/) || [''])[0];
}

/**
 * 行首空白的视觉列宽。
 * tab 必须按制表位推进（而不是当成固定 4 个空格），
 * 否则「空格 + tab」这种混写会少算列宽，深层子任务就会和上一层挤在同一级。
 */
function indentWidth(str) {
  let col = 0;
  const s = String(str || '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === ' ') col += 1;
    else if (ch === '\t') col += TAB_SIZE - (col % TAB_SIZE);
    else break;
  }
  return col;
}

/** 一个缩进层级对应的空白 */
function canonicalIndent(style, depth) {
  if (!depth || depth < 1) return '';
  const st = style || { useTabs: true, size: TAB_SIZE };
  return st.useTabs ? '\t'.repeat(depth) : ' '.repeat(st.size * depth);
}

/**
 * 推断一个看板块的缩进风格：用 tab 还是空格、一层占几列。
 * 层级换算、Tab 缩进、规范化命令都以这个单位为准。
 */
function detectIndentStyle(lines) {
  let tabs = 0;
  let spaces = 0;
  const deltas = new Map();
  let prev = null;

  (lines || []).forEach((line) => {
    if (!String(line).trim()) {
      prev = null;
      return;
    }
    const lead = leading(line);
    if (!lead) {
      prev = 0;
      return;
    }
    if (lead[0] === '\t') tabs += 1;
    else spaces += 1;
    const w = indentWidth(lead);
    if (prev != null && w > prev) {
      const d = w - prev;
      deltas.set(d, (deltas.get(d) || 0) + 1);
    }
    prev = w;
  });

  const useTabs = tabs > spaces;
  let size = TAB_SIZE;
  let best = 0;
  deltas.forEach((n, d) => {
    if (d < 1 || d > 8) return;
    if (n > best || (n === best && d < size)) {
      size = d;
      best = n;
    }
  });
  if (useTabs) size = TAB_SIZE;
  return { useTabs, size };
}

/** 设置项 indentUnit 覆盖自动推断 */
function resolveStyle(plugin, detected) {
  const pref = (plugin && plugin.settings && plugin.settings.indentUnit) || 'auto';
  if (pref === 'tab') return { useTabs: true, size: TAB_SIZE };
  if (pref === '2') return { useTabs: false, size: 2 };
  if (pref === '4') return { useTabs: false, size: 4 };
  return detected || { useTabs: true, size: TAB_SIZE };
}

function parseBoard(source) {
  const lines = String(source || '').replace(/\r\n?/g, '\n').split('\n');
  const lanes = [];
  const style = detectIndentStyle(lines);
  let current = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const laneMatch = line.match(LANE_RE);
    if (laneMatch) {
      const title = laneMatch[1];
      const limitMatch = title.match(LIMIT_RE);
      current = {
        index: lanes.length,
        title,
        name: limitMatch ? limitMatch[1].trim() : title,
        limit: limitMatch ? parseInt(limitMatch[2], 10) : null,
        titleIdx: i,
        items: [],
      };
      lanes.push(current);
      continue;
    }
    if (!current) continue;
    if (INDENT_RE.test(line)) continue;

    const bullet = line.match(BULLET_RE);
    if (!bullet) continue;

    // 卡片正文 = 紧随其后的缩进行；中间允许夹空行（深度层级里常用来分组），
    // 否则一个空行就会把后面整段子任务从看板上抹掉。
    let end = i + 1;
    while (end < lines.length) {
      const next = lines[end];
      if (LANE_RE.test(next)) break;
      if (next.trim() === '') {
        let k = end + 1;
        while (k < lines.length && lines[k].trim() === '') k++;
        if (k < lines.length && INDENT_RE.test(lines[k]) && !LANE_RE.test(lines[k])) {
          end = k;
          continue;
        }
        break;
      }
      if (!INDENT_RE.test(next)) break;
      end++;
    }

    const card = line.match(CARD_RE);
    current.items.push({
      startIdx: i,
      endIdx: end,
      bullet: bullet[1],
      hasCheckbox: !!card,
      checked: card ? card[2].toLowerCase() === 'x' : false,
      text: card ? card[3] : bullet[2],
      raw: line,
      children: parseChildren(lines, i, end, style),
    });
    i = end - 1;
  }

  return { lines, lanes, style };
}

/**
 * 把卡片下面的缩进行解析成嵌套的子任务树。
 *
 * 层级不按「和上一个兄弟差多少」判断，而是先按块内缩进单位把列宽量化成整数层级，
 * 再比较层级大小。这样「tab + 2 空格」这类混写（10 列夹在 8、12 之间）落在哪一层
 * 就只取决于它自身的列宽，不会因为前后文顺序不同而在第 3、4 层出现层级漂移。
 */
function parseChildren(lines, startIdx, endIdx, style) {
  const st = style || { useTabs: true, size: TAB_SIZE };
  const unit = st.size > 0 ? st.size : TAB_SIZE;
  const roots = [];
  const stack = [];

  for (let i = startIdx + 1; i < endIdx; i++) {
    const line = lines[i];
    if (!line.trim()) continue;

    const indent = indentWidth(leading(line));
    const task = line.match(SUB_TASK_RE);
    const bullet = !task ? line.match(SUB_BULLET_RE) : null;

    const node = task
      ? { kind: 'task', checked: task[2].toLowerCase() === 'x', text: task[3], lineIdx: i, indent, depth: 0, children: [] }
      : bullet
        ? { kind: 'bullet', text: bullet[2], lineIdx: i, indent, depth: 0, children: [] }
        : { kind: 'text', text: line.trim(), lineIdx: i, indent, depth: 0, children: [] };

    // 先按块内单位把列宽量化成层级：10 列在 4 列单位下就是第 3 层，
    // 不会因为「比上一个兄弟少 2 列」被误判成同层或上一层。
    const level = Math.max(0, Math.round(indent / unit));
    while (stack.length && stack[stack.length - 1].level >= level) stack.pop();

    const parent = stack.length ? stack[stack.length - 1] : null;
    node.depth = parent ? parent.node.depth + 1 : 0;
    if (parent) parent.node.children.push(node);
    else roots.push(node);
    stack.push({ level, node });
  }

  return roots;
}

function toLines(source) {
  return String(source || '').replace(/\r\n?/g, '\n').split('\n');
}

/**
 * 在行数组里把一张卡片（可能带缩进子行）搬到 target 行号之前。
 * 纯函数，方便单独验证。
 */
function moveItemLines(lines, item, target) {
  const block = lines.slice(item.startIdx, item.endIdx);
  if (block.length === 0) return lines;
  lines.splice(item.startIdx, item.endIdx - item.startIdx);
  let at = target;
  if (item.startIdx < target) at = target - block.length;
  lines.splice(at, 0, ...block);
  return lines;
}

/** 该列末尾应有的插入行号（跳过列尾空行） */
function laneInsertIndex(parsed, lane) {
  const next = parsed.lanes[lane.index + 1];
  let end = next ? next.titleIdx : parsed.lines.length;
  while (end - 1 > lane.titleIdx && parsed.lines[end - 1].trim() === '') end--;
  return end;
}

function findDate(text) {
  for (const re of DATE_RES) {
    const m = text.match(re);
    if (m) return m[1];
  }
  return null;
}

function displayText(text) {
  let out = text;
  for (const re of DATE_RES) {
    out = out.replace(new RegExp(re.source, 'g'), '');
  }
  return out.replace(/\s{2,}/g, ' ').trim();
}

function splitTags(text) {
  const tags = [];
  let m;
  TAG_RE.lastIndex = 0;
  while ((m = TAG_RE.exec(text))) tags.push(m[2]);
  const rest = text.replace(TAG_RE, '$1').replace(/\s{2,}/g, ' ').trim();
  return { text: rest, tags };
}

function dueClass(dateStr) {
  if (!dateStr) return '';
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const d = new Date(dateStr + 'T00:00:00').getTime();
  if (isNaN(d)) return '';
  if (d < today) return 'ikb-due-over';
  if (d === today) return 'ikb-due-today';
  return 'ikb-due-later';
}

function shortDate(dateStr) {
  return dateStr.slice(5).replace('-', '/');
}

/* ------------------------------------------------------- 定位与写回文件 */

function locateBlock(fileLines, info) {
  const start = info.lineStart;
  const end = info.lineEnd;
  if (
    Number.isInteger(start) &&
    Number.isInteger(end) &&
    isFence(fileLines[start]) &&
    isFence(fileLines[end])
  ) {
    return { contentStart: start + 1, contentEnd: end };
  }
  for (let i = Math.max(0, start - 8); i <= Math.min(fileLines.length - 1, start + 8); i++) {
    if (!isFence(fileLines[i])) continue;
    const marker = fileLines[i].trim().charAt(0);
    for (let j = i + 1; j < fileLines.length; j++) {
      if (isFence(fileLines[j]) && fileLines[j].trim().charAt(0) === marker) {
        return { contentStart: i + 1, contentEnd: j };
      }
    }
  }
  return null;
}

function findBlockBySource(fileLines, sourceLines) {
  const n = sourceLines.length;
  for (let i = 0; i + n + 1 < fileLines.length; i++) {
    if (!isFence(fileLines[i])) continue;
    let ok = true;
    for (let k = 0; k < n; k++) {
      if (fileLines[i + 1 + k] !== sourceLines[k]) {
        ok = false;
        break;
      }
    }
    if (ok && isFence(fileLines[i + n + 1])) {
      return { contentStart: i + 1, contentEnd: i + n + 1 };
    }
  }
  return null;
}

/**
 * 找到当前块在文件里的行区间。
 * getSectionInfo 在实时预览里经常返回 null 或返回整段而不是围栏，所以不能只依赖它：
 * 先试着用它给的行号，再校验内容是否与本块源码一致；对不上就在全文里按源码精确匹配。
 */
function resolveRange(fileLines, info, sourceLines) {
  if (info) {
    const r = locateBlock(fileLines, info);
    if (r) {
      const cur = fileLines.slice(r.contentStart, r.contentEnd);
      if (cur.join('\n') === sourceLines.join('\n')) return r;
    }
  }
  return findBlockBySource(fileLines, sourceLines);
}

async function commitBlock(plugin, ctx, el, source, mutate) {
  const file = plugin.app.vault.getAbstractFileByPath(ctx.sourcePath);
  if (!(file instanceof TFile)) {
    new Notice('内嵌看板：找不到源文件');
    return false;
  }

  const sourceLines = toLines(source);
  const info = ctx.getSectionInfo(el);
  let changed = false;
  let located = false;

  await plugin.app.vault.process(file, (raw) => {
    const fileLines = toLines(raw);
    const range = resolveRange(fileLines, info, sourceLines);
    if (!range) return raw;
    located = true;

    const content = fileLines.slice(range.contentStart, range.contentEnd);
    const next = mutate(content.slice());
    if (!Array.isArray(next)) return raw;
    if (next.join('\n') === content.join('\n')) return raw;

    changed = true;
    return [
      ...fileLines.slice(0, range.contentStart),
      ...next,
      ...fileLines.slice(range.contentEnd),
    ].join('\n');
  });

  if (!located) {
    new Notice('内嵌看板：没定位到这个代码块，写回失败。请切换一次视图后重试。');
  }
  return changed;
}

function mutateBoard(plugin, ctx, el, source, fn) {
  return commitBlock(plugin, ctx, el, source, fn);
}

/* ------------------------------------------------------------- 渲染 */

function autoGrow(ta) {
  ta.style.height = 'auto';
  ta.style.height = Math.min(240, Math.max(26, ta.scrollHeight)) + 'px';
}

function renderMarkdown(plugin, text, target, ctx) {
  const shown = text || '';
  // 纯文本卡片不走去渲染器，避免主题的段落间距把卡片撑高
  if (!looksLikeMarkdown(shown)) {
    target.setText(shown);
    return;
  }
  try {
    const r = MarkdownRenderer.render(plugin.app, shown, target, ctx.sourcePath, plugin);
    if (r && typeof r.catch === 'function') r.catch(() => {});
  } catch (e) {
    target.setText(shown);
  }
}

function looksLikeMarkdown(s) {
  // 覆盖常用内联语法：粗体/斜体/删除线/高亮/行内代码/双链/链接/标题/公式/引用/表格
  return /(\*\*|__|~~|==|`|\[\[|\[[^\]]*\]\(|^#{1,6}\s|\$[^$\n]+\$|\*[^*\s]|_[^_\s]|^\s*>|\|)/.test(s);
}

function renderBoard(plugin, source, el, ctx) {
  const settings = plugin.settings || DEFAULT_SETTINGS;
  const parsed = parseBoard(source);
  el.empty();
  el.addClass('inline-kanban-host');
  if (settings.listWidth) el.style.setProperty('--ikb-lane-width', `${settings.listWidth}px`);

  const board = el.createDiv({ cls: 'ikb-board' });

  if (parsed.lanes.length === 0) {
    const empty = board.createDiv({ cls: 'ikb-empty' });
    empty.createDiv({ text: '还没有列。用 ## 标题 定义一列，列下面用 - [ ] 写卡片。' });
    const btn = empty.createEl('button', { cls: 'ikb-btn', text: '添加第一列' });
    btn.addEventListener('click', async () => {
      await mutateBoard(plugin, ctx, el, source, (lines) => {
        const next = lines.slice();
        while (next.length && next[next.length - 1].trim() === '') next.pop();
        if (next.length) next.push('');
        next.push('## 待办', '- [ ] 第一张卡片', '');
        return next;
      });
    });
    return;
  }

  parsed.lanes.forEach((lane) => {
    const laneEl = board.createDiv({ cls: 'ikb-lane' });

    const header = laneEl.createDiv({ cls: 'ikb-lane-header' });
    const titleEl = header.createDiv({ cls: 'ikb-lane-title', text: lane.name });
    const openCount = lane.items.filter((it) => !it.checked).length;

    if (!settings.hideCardCounts) {
      if (lane.limit != null) {
        header.createDiv({ cls: 'ikb-lane-count', text: `${openCount}/${lane.limit}` });
        if (openCount > lane.limit) laneEl.addClass('ikb-over');
      } else if (lane.items.length) {
        header.createDiv({ cls: 'ikb-lane-count', text: String(lane.items.length) });
      }
    } else if (lane.limit != null && openCount > lane.limit) {
      laneEl.addClass('ikb-over');
    }

    const delLane = header.createDiv({ cls: 'ikb-lane-del', text: '×', attr: { 'aria-label': '删除此列' } });
    delLane.addEventListener('click', async (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const nextLane = parsed.lanes[lane.index + 1];
      const start = lane.titleIdx;
      const end = nextLane ? nextLane.titleIdx : parsed.lines.length;
      if (lane.items.length) {
        const ok = window.confirm(`删除列「${lane.name}」及其中的 ${lane.items.length} 张卡片？`);
        if (!ok) return;
      }
      await mutateBoard(plugin, ctx, el, source, (lines) => {
        lines.splice(start, end - start);
        if (lines[start] !== undefined && LANE_RE.test(lines[start] || '')) {
          if (start - 1 < 0 || lines[start - 1].trim() !== '') lines.splice(start, 0, '');
        }
        return lines;
      });
    });

    titleEl.addEventListener('click', () => beginLaneRename(plugin, ctx, el, source, lane, titleEl));

    const body = laneEl.createDiv({ cls: 'ikb-lane-body' });

    lane.items.forEach((item, itemIdx) => {
      body.appendChild(buildCard(plugin, ctx, el, source, lane, item, itemIdx));
    });

    body.addEventListener('dragover', (ev) => {
      if (!dragging) return;
      ev.preventDefault();
      ev.dataTransfer.dropEffect = 'move';
      const idx = computeDropIndex(body, ev.clientY);
      body.dataset.dropIndex = String(idx);
      paintDropIndicator(body, idx);
    });
    body.addEventListener('dragleave', (ev) => {
      if (ev.relatedTarget && body.contains(ev.relatedTarget)) return;
      clearDropIndicator();
    });
    body.addEventListener('drop', async (ev) => {
      ev.preventDefault();
      if (!dragging || dragging.source !== source) {
        dragging = null;
        clearDropIndicator();
        return;
      }
      const at = Number(body.dataset.dropIndex || 0);
      const from = dragging;
      dragging = null;
      clearDropIndicator();
      await moveCard(plugin, ctx, el, source, from, lane.index, at);
    });

    const addBtn = laneEl.createDiv({ cls: 'ikb-lane-add', text: '+ 新建卡片' });
    addBtn.addEventListener('click', () => beginCompose(plugin, ctx, el, source, lane, laneEl));
  });

  const addLane = board.createDiv({ cls: 'ikb-add-lane', text: '+ 新列' });
  addLane.addEventListener('click', async () => {
    await mutateBoard(plugin, ctx, el, source, (lines) => {
      const next = lines.slice();
      while (next.length && next[next.length - 1].trim() === '') next.pop();
      next.push('', '## 新列', '');
      return next;
    });
  });
}

function buildCard(plugin, ctx, el, source, lane, item, itemIdx) {
  const settings = plugin.settings || DEFAULT_SETTINGS;
  const card = createDiv({ cls: 'ikb-card', attr: { draggable: 'true' } });
  const due = findDate(item.text);
  if (due) card.addClass(dueClass(due));
  if (item.checked) card.addClass('ikb-checked');
  if (!settings.showCardCheckbox) card.addClass('ikb-no-check');

  const row = card.createDiv({ cls: 'ikb-card-row' });

  if (item.hasCheckbox) {
    const cb = row.createEl('input', { cls: 'ikb-check', attr: { type: 'checkbox' } });
    cb.checked = item.checked;
    cb.addEventListener('click', (ev) => ev.stopPropagation());
    cb.addEventListener('change', async () => {
      const target = cb.checked;
      const ok = await mutateBoard(plugin, ctx, el, source, (lines) => {
        const m = (lines[item.startIdx] || '').match(CARD_RE);
        if (!m) return lines;
        lines[item.startIdx] = `${m[1]} [${target ? 'x' : ' '}]${m[3] ? ' ' + m[3] : ''}`;
        return lines;
      });
      if (!ok) cb.checked = !target;
    });
  }

  const textEl = row.createDiv({ cls: 'ikb-card-text' });
  let body = displayText(item.text);
  let tags = [];
  if (settings.moveTagsToFooter) {
    const r = splitTags(body);
    body = r.text;
    tags = r.tags;
  }
  renderMarkdown(plugin, body, textEl, ctx);
  if (!body) textEl.addClass('ikb-card-empty');

  textEl.addEventListener('dblclick', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    beginCardEdit(plugin, ctx, el, source, item, textEl);
  });

  const del = row.createDiv({ cls: 'ikb-card-del', text: '×', attr: { 'aria-label': '删除卡片' } });
  del.addEventListener('click', async (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    await mutateBoard(plugin, ctx, el, source, (lines) => {
      lines.splice(item.startIdx, item.endIdx - item.startIdx);
      return lines;
    });
  });

  if (item.children.length) {
    const sub = card.createDiv({ cls: 'ikb-subtasks' });
    renderSubtree(plugin, ctx, el, source, sub, item.children);
  }

  const footerBits = [];
  if (due) footerBits.push({ cls: 'ikb-chip', text: shortDate(due) });
  tags.forEach((t) => footerBits.push({ cls: 'ikb-chip ikb-chip-tag', text: '#' + t }));
  if (footerBits.length) {
    const meta = card.createDiv({ cls: 'ikb-card-meta' });
    footerBits.forEach((b) => meta.createDiv({ cls: b.cls, text: b.text }));
  }

  card.addEventListener('dragstart', (ev) => {
    dragging = { laneIndex: lane.index, itemIndex: itemIdx, source };
    card.addClass('ikb-dragging');
    ev.dataTransfer.effectAllowed = 'move';
    try {
      ev.dataTransfer.setData('text/plain', item.text);
    } catch (e) {
      /* 忽略 */
    }
  });
  card.addEventListener('dragend', () => {
    dragging = null;
    card.removeClass('ikb-dragging');
    clearDropIndicator();
  });

  return card;
}

/** 递归渲染子任务树（可勾选，写回对应行） */
function renderSubtree(plugin, ctx, el, source, host, nodes) {
  const list = host.createEl('ul', { cls: 'ikb-sub-list' });
  nodes.forEach((node) => {
    const li = list.createEl('li', { cls: 'ikb-sub-item' });
    const row = li.createDiv({ cls: 'ikb-sub-row' });

    if (node.kind === 'task') {
      const cb = row.createEl('input', { cls: 'ikb-check ikb-sub-check', attr: { type: 'checkbox' } });
      cb.checked = node.checked;
      cb.addEventListener('click', (ev) => ev.stopPropagation());
      cb.addEventListener('change', async () => {
        const target = cb.checked;
        const ok = await mutateBoard(plugin, ctx, el, source, (lines) => {
          const m = (lines[node.lineIdx] || '').match(SUB_TASK_RE);
          if (!m) return lines;
          lines[node.lineIdx] = `${m[1]}- [${target ? 'x' : ' '}]${m[3] ? ' ' + m[3] : ''}`;
          return lines;
        });
        if (!ok) cb.checked = !target;
      });
    } else if (node.kind === 'bullet') {
      row.createSpan({ cls: 'ikb-sub-dot', text: '·' });
    }

    const textEl = row.createDiv({ cls: 'ikb-sub-text' });
    renderMarkdown(plugin, displayText(node.text), textEl, ctx);
    if (node.kind === 'task' && node.checked) textEl.addClass('ikb-sub-done');

    if (node.children.length) renderSubtree(plugin, ctx, el, source, li, node.children);
  });
}

/* ------------------------------------------------------------- 交互 */

let dragging = null;

function clearDropIndicator() {
  document.querySelectorAll('.ikb-drop-before, .ikb-drop-after').forEach((n) => {
    n.removeClass('ikb-drop-before');
    n.removeClass('ikb-drop-after');
  });
}

function paintDropIndicator(body, idx) {
  clearDropIndicator();
  const cards = Array.from(body.children).filter((c) => c.hasClass && c.hasClass('ikb-card'));
  if (cards.length === 0) return;
  if (idx >= cards.length) cards[cards.length - 1].addClass('ikb-drop-after');
  else cards[idx].addClass('ikb-drop-before');
}

function computeDropIndex(body, clientY) {
  const cards = Array.from(body.children).filter((c) => c.hasClass && c.hasClass('ikb-card'));
  for (let i = 0; i < cards.length; i++) {
    const r = cards[i].getBoundingClientRect();
    if (clientY < r.top + r.height / 2) return i;
  }
  return cards.length;
}

async function moveCard(plugin, ctx, el, source, from, toLaneIndex, toItemIndex) {
  const parsed = parseBoard(source);
  const fromLane = parsed.lanes[from.laneIndex];
  const toLane = parsed.lanes[toLaneIndex];
  if (!fromLane || !toLane) return;
  const item = fromLane.items[from.itemIndex];
  if (!item) return;

  const target =
    toItemIndex < toLane.items.length
      ? toLane.items[toItemIndex].startIdx
      : laneInsertIndex(parsed, toLane);

  if (from.laneIndex === toLaneIndex && target >= item.startIdx && target <= item.endIdx) {
    return;
  }

  await mutateBoard(plugin, ctx, el, source, (lines) => moveItemLines(lines, item, target));
}

function beginCardEdit(plugin, ctx, el, source, item, textEl) {
  const settings = plugin.settings || DEFAULT_SETTINGS;
  const raw = item.text;
  textEl.empty();
  textEl.addClass('ikb-editing');

  const ta = textEl.createEl('textarea', { cls: 'ikb-edit' });
  ta.value = raw;
  autoGrow(ta);
  ta.focus();
  ta.setSelectionRange(raw.length, raw.length);

  let done = false;
  const finish = async (commit) => {
    if (done) return;
    done = true;
    const value = ta.value.replace(/[ \t]+$/gm, '').trim();
    if (!commit || value === raw) {
      renderBoard(plugin, source, el, ctx);
      return;
    }
    const style = resolveStyle(plugin, parseBoard(source).style);
    const parts = value.split('\n');
    const first = (parts.shift() || '').trim();
    // 保留用户在编辑框里自己敲出的层级：按块内缩进单位换算成规范层级，
    // 旧实现把每一行都压成固定的两级空格，多行卡片保存一次就把子树拍平了。
    const rest = parts
      .filter((s) => s.trim() !== '')
      .map((s) => {
        const depth = Math.max(1, Math.round(indentWidth(leading(s)) / style.size));
        return canonicalIndent(style, depth) + s.trim();
      });
    const changed = await mutateBoard(plugin, ctx, el, source, (lines) => {
      const m = (lines[item.startIdx] || '').match(CARD_RE);
      if (!m) return lines;
      lines[item.startIdx] = `${m[1]} [${m[2]}]${first ? ' ' + first : ''}`;
      if (rest.length) lines.splice(item.startIdx + 1, 0, ...rest);
      return lines;
    });
    if (!changed) renderBoard(plugin, source, el, ctx);
  };

  ta.addEventListener('input', () => autoGrow(ta));
  ta.addEventListener('keydown', (ev) => {
    ev.stopPropagation();
    if (ev.key === 'Enter') {
      const wantsNewline = settings.newLineTrigger === 'enter' ? !ev.shiftKey : ev.shiftKey;
      if (wantsNewline) return;
      ev.preventDefault();
      finish(true);
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      finish(false);
    }
  });
  ta.addEventListener('blur', () => finish(true));
}

function beginLaneRename(plugin, ctx, el, source, lane, titleEl) {
  const input = createEl('input', { cls: 'ikb-lane-input', attr: { type: 'text' } });
  input.value = lane.title;
  titleEl.replaceWith(input);
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);

  let done = false;
  const finish = async (commit) => {
    if (done) return;
    done = true;
    const value = input.value.trim();
    if (!commit || !value || value === lane.title) {
      renderBoard(plugin, source, el, ctx);
      return;
    }
    const changed = await mutateBoard(plugin, ctx, el, source, (lines) => {
      lines[lane.titleIdx] = '## ' + value;
      return lines;
    });
    if (!changed) renderBoard(plugin, source, el, ctx);
  };

  input.addEventListener('keydown', (ev) => {
    ev.stopPropagation();
    if (ev.key === 'Enter') {
      ev.preventDefault();
      finish(true);
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      finish(false);
    }
  });
  input.addEventListener('blur', () => finish(true));
}

function beginCompose(plugin, ctx, el, source, lane, laneEl) {
  const existing = laneEl.querySelector('.ikb-compose');
  if (existing) {
    existing.querySelector('textarea').focus();
    return;
  }
  const wrap = laneEl.createDiv({ cls: 'ikb-compose' });
  const ta = wrap.createEl('textarea', { cls: 'ikb-edit', attr: { placeholder: '卡片内容，Enter 保存' } });
  autoGrow(ta);
  ta.focus();

  let done = false;
  const finish = async (commit) => {
    if (done) return;
    done = true;
    const value = ta.value.replace(/[\r\n]+/g, ' ').trim();
    wrap.remove();
    if (!commit || !value) return;
    await mutateBoard(plugin, ctx, el, source, (lines) => {
      const parsed = parseBoard(lines.join('\n'));
      const target = parsed.lanes[lane.index];
      const at = target ? laneInsertIndex(parsed, target) : lines.length;
      const prepend = plugin.settings && plugin.settings.prependNewCards;
      const insertAt = prepend ? target.titleIdx + 1 : at;
      lines.splice(insertAt, 0, `- [ ] ${value}`);
      return lines;
    });
  };

  ta.addEventListener('input', () => autoGrow(ta));
  ta.addEventListener('keydown', (ev) => {
    ev.stopPropagation();
    if (ev.key === 'Enter' && !ev.shiftKey) {
      ev.preventDefault();
      finish(true);
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      finish(false);
    }
  });
  ta.addEventListener('blur', () => finish(true));
}

/* ------------------------------------------------------------- 设置面板 */

class InlineKanbanSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    const s = this.plugin.settings;
    const save = async () => {
      await this.plugin.saveSettings();
      this.plugin.rerenderPreviews();
    };

    containerEl.createEl('h2', { text: '内嵌看板' });
    containerEl.createEl('p', {
      cls: 'setting-item-description',
      text: '这些是全局默认值，对所有 ```kanban 代码块生效。',
    });

    new Setting(containerEl)
      .setName('显示卡片复选框')
      .setDesc('关闭后复选框只在鼠标悬停时出现。')
      .addToggle((t) =>
        t.setValue(s.showCardCheckbox).onChange(async (v) => {
          s.showCardCheckbox = v;
          await save();
        })
      );

    new Setting(containerEl)
      .setName('隐藏列标题里的卡片计数')
      .setDesc('打开后列头只显示标题。')
      .addToggle((t) =>
        t.setValue(s.hideCardCounts).onChange(async (v) => {
          s.hideCardCounts = v;
          await save();
        })
      );

    new Setting(containerEl)
      .setName('列宽')
      .setDesc('单位像素。默认 272。')
      .addText((text) =>
        text
          .setPlaceholder('272')
          .setValue(String(s.listWidth))
          .onChange(async (v) => {
            const n = parseInt(v, 10);
            s.listWidth = Number.isFinite(n) && n >= 160 ? n : 272;
            await save();
          })
      );

    new Setting(containerEl)
      .setName('新建卡片位置')
      .setDesc('新卡片加到列首还是列尾。')
      .addDropdown((d) =>
        d
          .addOption('append', '列尾')
          .addOption('prepend', '列首')
          .setValue(s.prependNewCards ? 'prepend' : 'append')
          .onChange(async (v) => {
            s.prependNewCards = v === 'prepend';
            await save();
          })
      );

    new Setting(containerEl)
      .setName('换行键')
      .setDesc('选定哪个键插入换行，另一个键则保存并结束编辑。')
      .addDropdown((d) =>
        d
          .addOption('shift', 'Shift + Enter')
          .addOption('enter', 'Enter')
          .setValue(s.newLineTrigger)
          .onChange(async (v) => {
            s.newLineTrigger = v;
            await save();
          })
      );

    new Setting(containerEl)
      .setName('标签移到卡片底部')
      .setDesc('打开后 #tag 从正文里提取出来，显示为卡片底部的标签块。')
      .addToggle((t) =>
        t.setValue(s.moveTagsToFooter).onChange(async (v) => {
          s.moveTagsToFooter = v;
          await save();
        })
      );

    new Setting(containerEl)
      .setName('子任务缩进单位')
      .setDesc('代码块里 Tab / Shift+Tab 与「规范化缩进」使用的单位。自动 = 按块内已有缩进推断。')
      .addDropdown((d) =>
        d
          .addOption('auto', '自动')
          .addOption('tab', 'Tab')
          .addOption('2', '2 空格')
          .addOption('4', '4 空格')
          .setValue(s.indentUnit || 'auto')
          .onChange(async (v) => {
            s.indentUnit = v;
            await save();
          })
      );

    containerEl.createEl('h3', { text: '与 obsidian-kanban 的差异' });
    containerEl.createEl('p', {
      cls: 'setting-item-description',
      text: '看板定义存在代码块里，因此不支持按文件单独设置、归档卡片、从卡片新建笔记这几项需要独占文件的特性。',
    });
  }
}


/* --------------------------------------------------- 代码块内的回车行为 */

/**
 * 向上找最近的一条围栏：
 * 带语言（```kanban）说明光标在这个块内部，裸围栏（```）说明已经出了块。
 */
function boardFenceAt(editor, line) {
  for (let i = line; i >= 0; i--) {
    const text = editor.getLine(i) || '';
    const m = text.match(/^[ \t]{0,3}(`{3,}|~{3,})(.*)$/);
    if (!m) continue;
    const lang = m[2].trim().split(/\s+/)[0].toLowerCase();
    return lang;
  }
  return '';
}

/** 光标所在看板块的缩进风格（设置项可覆盖自动推断的结果） */
function styleForBlock(plugin, editor, line) {
  let start = line;
  while (start >= 0) {
    if (isFence(editor.getLine(start) || '')) break;
    start--;
  }
  if (start < 0) return resolveStyle(plugin, null);

  const body = [];
  for (let i = start + 1; i < editor.lineCount(); i++) {
    if (isFence(editor.getLine(i) || '')) break;
    body.push(editor.getLine(i) || '');
  }
  return resolveStyle(plugin, detectIndentStyle(body));
}

/**
 * 在看板代码块里按回车 / Tab 时接管缩进：
 * - 回车只换行，不续写列表符号，并沿用「规范化之后」的本行层级；
 * - Tab / Shift+Tab 按块内单位整级缩进、退格，避免 tab 与 2 空格混写。
 * 层级一旦混写，第 3 层之后就会出现「看起来深一层、渲染却同层」的错位。
 */
function handleBoardKeys(plugin, ev) {
  if (ev.isComposing || ev.keyCode === 229) return;
  if (ev.ctrlKey || ev.metaKey || ev.altKey) return;

  // 看板自己渲染出来的输入框（改卡片 / 新建卡片）里的回车和 Tab 要保持原生行为
  const target = ev.target;
  const tag = (target && target.tagName) || '';
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(tag)) return;
  if (target && target.closest && target.closest('.inline-kanban-host')) return;

  const view = plugin.app.workspace.getActiveViewOfType(MarkdownView);
  if (!view || !view.editor) return;
  if (!view.containerEl.contains(target)) return;

  const editor = view.editor;
  const cur = editor.getCursor();
  if (!cur || typeof cur.line !== 'number') return;

  const lang = boardFenceAt(editor, cur.line);
  if (lang !== 'kanban' && lang !== 'ikb') return;

  if (ev.key === 'Tab') {
    if (editor.somethingSelected && editor.somethingSelected()) return;
    const style = styleForBlock(plugin, editor, cur.line);
    const lineText = editor.getLine(cur.line) || '';
    const lead = leading(lineText);
    const level = Math.round(indentWidth(lead) / style.size);
    const nextLead = canonicalIndent(style, ev.shiftKey ? Math.max(0, level - 1) : level + 1);
    ev.preventDefault();
    ev.stopPropagation();
    if (nextLead === lead) return;
    editor.replaceRange(nextLead, { line: cur.line, ch: 0 }, { line: cur.line, ch: lead.length });
    editor.setCursor({ line: cur.line, ch: Math.max(0, cur.ch + nextLead.length - lead.length) });
    return;
  }

  if (ev.key !== 'Enter' || ev.shiftKey) return;
  if (editor.somethingSelected && editor.somethingSelected()) return;

  ev.preventDefault();
  ev.stopPropagation();

  const lineText = editor.getLine(cur.line) || '';
  const trimmedEnd = lineText.replace(/[ \t]+$/, '').length;
  let indent = '';
  if (cur.ch >= trimmedEnd) {
    // 只有光标在行尾时才沿用本行缩进；顺手把混写的缩进还原成规范形式
    const style = styleForBlock(plugin, editor, cur.line);
    const level = Math.round(indentWidth(leading(lineText)) / style.size);
    indent = canonicalIndent(style, level);
  }
  editor.replaceRange('\n' + indent, { line: cur.line, ch: cur.ch });
  editor.setCursor({ line: cur.line + 1, ch: indent.length });
}

/** 当前文件里所有 kanban / ikb 代码块的行区间 */
function boardRanges(editor) {
  const ranges = [];
  let open = -1;
  let marker = '';
  let lang = '';
  for (let i = 0; i < editor.lineCount(); i++) {
    const m = (editor.getLine(i) || '').match(/^[ \t]{0,3}(`{3,}|~{3,})(.*)$/);
    if (!m) continue;
    if (open < 0) {
      open = i;
      marker = m[1].charAt(0);
      lang = m[2].trim().split(/\s+/)[0].toLowerCase();
    } else if (m[1].charAt(0) === marker) {
      ranges.push({ start: open, end: i, lang });
      open = -1;
    }
  }
  return ranges;
}

/** 把每个子任务行的缩进重写成「单位 × 层级」，混合缩进一键恢复正常 */
function normalizeAllBoards(plugin, editor) {
  const ranges = boardRanges(editor).filter((r) => r.lang === 'kanban' || r.lang === 'ikb');
  if (!ranges.length) {
    new Notice('当前文件里没有看板代码块');
    return;
  }

  let changed = 0;
  for (let r = ranges.length - 1; r >= 0; r--) {
    const range = ranges[r];
    const body = [];
    for (let i = range.start + 1; i < range.end; i++) body.push(editor.getLine(i) || '');
    const parsed = parseBoard(body.join('\n'));
    const style = resolveStyle(plugin, parsed.style);

    const depthByLine = new Map();
    const mark = (nodes, depth) => {
      nodes.forEach((n) => {
        depthByLine.set(n.lineIdx, depth);
        mark(n.children, depth + 1);
      });
    };
    parsed.lanes.forEach((lane) => lane.items.forEach((it) => mark(it.children, 1)));
    if (!depthByLine.size) continue;

    const next = body.map((line, idx) => {
      if (!depthByLine.has(idx)) return line;
      return canonicalIndent(style, depthByLine.get(idx)) + line.slice(leading(line).length);
    });
    if (next.join('\n') === body.join('\n')) continue;

    editor.replaceRange(next.join('\n') + '\n', { line: range.start + 1, ch: 0 }, { line: range.end, ch: 0 });
    changed += 1;
  }

  new Notice(changed ? `已规范化 ${changed} 个看板的缩进` : '看板缩进已经是规范形式');
}

/* ------------------------------------------------------------- 插件 */

class InlineKanbanPlugin extends Plugin {
  async onload() {
    await this.loadSettings();

    const handler = (source, el, ctx) => {
      try {
        renderBoard(this, source, el, ctx);
      } catch (e) {
        console.error('[inline-kanban] render failed', e);
        el.empty();
        el.createDiv({ cls: 'ikb-empty', text: '内嵌看板渲染出错：' + (e && e.message ? e.message : e) });
      }
    };
    this.registerMarkdownCodeBlockProcessor('kanban', handler);
    this.registerMarkdownCodeBlockProcessor('ikb', handler);

    this.addSettingTab(new InlineKanbanSettingTab(this.app, this));

    // 看板代码块里的回车 / Tab：只换行 + 整级缩进，不续写列表符号
    this.registerDomEvent(document, 'keydown', (ev) => handleBoardKeys(this, ev), true);

    this.addCommand({
      id: 'normalize-indent',
      name: '规范化当前文件里看板的缩进',
      editorCallback: (editor) => normalizeAllBoards(this, editor),
    });

    this.addCommand({
      id: 'insert-board',
      name: '插入内嵌看板代码块',
      editorCallback: (editor) => {
        editor.replaceSelection(
          '```kanban\n## 待办\n- [ ] \n\n## 进行中\n- [ ] \n\n## 完成\n- [ ] \n```\n'
        );
      },
    });
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  rerenderPreviews() {
    this.app.workspace.getLeavesOfType('markdown').forEach((leaf) => {
      const view = leaf.view;
      if (view && view.previewMode && typeof view.previewMode.rerender === 'function') {
        view.previewMode.rerender(true);
      }
    });
  }
}

module.exports = InlineKanbanPlugin;

/* 供本地自测使用（Node 环境下 stub obsidian 后调用） */
module.exports.__test = {
  parseBoard,
  parseChildren,
  detectIndentStyle,
  indentWidth,
  leading,
  canonicalIndent,
  boardRanges,
  styleForBlock,
  normalizeAllBoards,
  handleBoardKeys,
  laneInsertIndex,
  moveItemLines,
  toLines,
  displayText,
  splitTags,
  findDate,
  dueClass,
  isFence,
  boardFenceAt,
};
