/*
 * 译文渲染 —— 目标是「像网页自己写出来的」，而不是贴上去的：
 *
 *   1. 默认把译文放进原文元素内部末尾（inside）。译文因此天然继承原文的字体、颜色、对齐、
 *      缩进，并位于原文的内边距 / 边框 / 背景之内（引用块竖线、卡片、提示框都能包住译文），
 *      段落间距也完全保持原样 —— 不会出现「译文贴着下一段」的错位感。
 *   2. 横向 flex/grid 容器：放进承载主要文本的子元素；找不到才退到容器之后（sibling），
 *      此时复制排版属性并用负 margin 抵消原文的下边距，让译文紧跟原文、间距仍归还给下一段。
 *   3. 横排导航 / 按钮 / 标签等短文本：行内（inline）追加，保持行高，不撑破固定高度的导航栏。
 *   4. 标记样式基于 currentColor 派生，自动适配网站配色与深色模式。
 *   5. 「仅译文」模式同样放在内部，并隐藏原文节点（可完整还原），列表、表格也生效。
 */
(function () {
  'use strict';
  const NS = globalThis.WPT || (globalThis.WPT = /** @type {any} */ ({}));
  if (NS.Renderer) return;

  const TAG = 'wpt-t';
  const XHTML_NS = 'http://www.w3.org/1999/xhtml';
  const RIGID_PARENT = new Set(['TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'COLGROUP', 'SELECT', 'UL', 'OL', 'DL', 'MENU']);
  const HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
  const BOX_CONTROL_TAGS = new Set(['A', 'BUTTON', 'LABEL', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
  const COMPACT_ROLES = new Set(['button', 'tab', 'menuitem', 'switch']);
  const SHORT_TEXT = 28;                     // 视觉长度（CJK 记 2）不超过该值视为短标签

  function tagOf(el) {
    return el && el.tagName ? el.tagName.toUpperCase() : '';
  }

  function makeEl(tag) {
    return typeof document.createElementNS === 'function' ? document.createElementNS(XHTML_NS, tag) : document.createElement(tag);
  }

  function isHiddenEl(el, cs) {
    if (!el || el.nodeType !== 1) return true;
    if (el.hasAttribute && el.hasAttribute('hidden')) return true;
    if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return true;
    if (typeof el.checkVisibility === 'function' && (!cs || cs.display !== 'contents')) {
      try { if (!el.checkVisibility({ visibilityProperty: true })) return true; } catch (e) {}
    }
    return false;
  }

  /* 当容器自身 font-size:0（只靠子元素重设字号）时，找第一个有可见字号的子元素作为排版来源 */
  function nonZeroFontSource(el) {
    const cs = css(el);
    if (!cs || parseFloat(cs.fontSize) !== 0 || !el.querySelectorAll) return null;
    const kids = el.querySelectorAll('*');
    for (let i = 0; i < kids.length && i < 20; i++) {
      if (isOurs(kids[i])) continue;
      const kcs = css(kids[i]);
      if (kcs && parseFloat(kcs.fontSize) > 0 && (kids[i].textContent || '').trim()) return kids[i];
    }
    return null;
  }

  function css(el) {
    try { return getComputedStyle(el); } catch (e) { return null; }
  }

  function visualLength(text) {
    const U = NS.util;
    return U && U.visualLength ? U.visualLength(text) : String(text || '').length;
  }

  /* 子元素按行排布：flex 行方向，或多列 grid */
  function isRowFlow(cs) {
    if (!cs) return false;
    const d = cs.display || '';
    if (d.indexOf('flex') >= 0) return String(cs.flexDirection || 'row').indexOf('column') !== 0;
    if (d.indexOf('grid') >= 0) {
      const cols = String(cs.gridTemplateColumns || 'none').trim();
      return cols !== 'none' && cols.split(/\s+/).length > 1;
    }
    return false;
  }

  function isHeading(el, src) {
    if (HEADING_TAGS.has(tagOf(el)) || (src && HEADING_TAGS.has(tagOf(src)))) return true;
    if (el && el.closest) {
      try {
        const h = el.closest('h1,h2,h3,h4,h5,h6');
        if (!h) return false;
        const hLen = cleanVisualLength(h.textContent);
        const eLen = cleanVisualLength(el.textContent);
        // 标题里的小徽章（如 BBC 的 LIVE 标签）不算标题本体
        return hLen > 0 && eLen >= hLen * 0.5;
      } catch (e) {}
    }
    return false;
  }

  function hasBoxStyle(cs) {
    if (!cs) return false;
    if (/^inline-(block|flex|grid)$/.test(cs.display || '')) return true;
    if (cs.backgroundColor && !/^(transparent|rgba\(0,\s*0,\s*0,\s*0\))$/.test(cs.backgroundColor)) return true;
    if (parseFloat(cs.borderTopWidth) > 0 || parseFloat(cs.borderBottomWidth) > 0 ||
        parseFloat(cs.borderLeftWidth) > 0 || parseFloat(cs.borderRightWidth) > 0) return true;
    if (parseFloat(cs.paddingLeft) > 2 || parseFloat(cs.paddingRight) > 2) return true;
    return false;
  }

  function isEllipsisTruncated(cs) {
    return !!(cs && cs.textOverflow === 'ellipsis' && cs.whiteSpace === 'nowrap' &&
      cs.overflowX && cs.overflowX !== 'visible');
  }

  /* 位于横向导航条内：nav / 导航类 role，矮且宽（排除窄高的纵向侧栏导航） */
  const NAV_SEL = 'nav,[role="navigation"],[role="menubar"],[role="tablist"]';
  const NAV_MAX_HEIGHT = 120;
  function inHorizontalNav(el) {
    const nav = el && el.closest ? el.closest(NAV_SEL) : null;
    if (!nav || !nav.getBoundingClientRect) return false;
    const r = nav.getBoundingClientRect();
    return r.height > 0 && r.height <= NAV_MAX_HEIGHT && (r.width === 0 || r.width >= r.height * 1.5);
  }

  /*
   * 位于纵向侧栏 / 纵向列表（ul/ol/menu 不是横排 flex/grid，或 aside / tree）：
   * 纵向列表里宽度紧凑而高度自由，块级换行比行内追加更整齐，也不会把条目撑出侧栏右边界。
   */
  function inVerticalList(el) {
    for (let c = el, d = 0; c && d < 6; c = composedParent(c), d++) {
      const t = tagOf(c);
      if (t === 'BODY' || t === 'HTML') return false;
      if (t === 'LI') {
        const list = composedParent(c);
        if (list && !isRowFlow(css(list))) return true;
        return false;
      }
      const role = c.getAttribute ? c.getAttribute('role') : '';
      if (role === 'treeitem' || role === 'tree') return true;
      if (t === 'ASIDE') return true;
    }
    return false;
  }

  /*
   * 真正的多项横向条（横排导航、标签页、多按钮操作条）：
   * 不能单凭父级 display:flex 就判定为横排条——现代网页的「图标 + 单条文字」链接、
   * 「标题 + 操作按钮」页眉都是 flex 行，必须满足导航语义或至少有 2 个带文字的横排兄弟。
   */
  function inHorizontalStrip(el, parent, pcs) {
    if (!parent || !isRowFlow(pcs)) return false;
    const ptag = tagOf(parent);
    const prole = parent.getAttribute ? parent.getAttribute('role') : '';
    if (ptag === 'NAV' || ptag === 'MENU' || prole === 'menubar' || prole === 'tablist' || prole === 'toolbar') {
      // 纵向高侧栏（如 height > 120 的 <nav>）不算横排条
      if (parent.getBoundingClientRect) {
        const r = parent.getBoundingClientRect();
        if (r.height > NAV_MAX_HEIGHT && r.width > 0 && r.height > r.width) return false;
      }
      return true;
    }
    let textSibs = 0;
    const kids = parent.children || [];
    for (let i = 0; i < kids.length && i < 30; i++) {
      const k = kids[i];
      if (isOurs(k) || NON_TEXT_TAGS.has(tagOf(k))) continue;
      if (isHiddenEl(k, css(k))) continue;
      if (/[\p{L}\p{N}]/u.test(k.textContent || '')) {
        textSibs++;
        if (textSibs >= 2) return true;
      }
    }
    return false;
  }

  /*
   * 紧凑交互控件（按钮 / 徽章 / 胶囊标签）：行内追加保持单行紧凑；
   * 纵向侧栏里的全宽列表链接或 space-between 折叠按钮仍按块级堆叠。
   */
  function isCompactControl(el, cs) {
    if (!el || !cs) return false;
    const t = tagOf(el);
    const role = el.getAttribute ? el.getAttribute('role') : '';
    const isBtn = t === 'BUTTON' || (role && COMPACT_ROLES.has(role));
    if (cs.justifyContent === 'space-between') return false;
    if (inVerticalList(el) && !isBtn) return false;
    if (isBtn) return !inVerticalList(el);
    if (/^inline-(block|flex|grid)$/.test(cs.display || '')) return true;
    if (cs.display === 'inline') return true;
    return false;
  }

  /*
   * 导航条里的行内译文是否「放不下」：译文自身折成多行、换到原文首行的上方/下方，或被容器裁切。
   * 注意：同行的中文字体盒高常比拉丁字母高 2–4px，必须比较是否换到另一行（top >= line.bottom - 2），
   * 而不能用 rects.bottom > line.bottom + 2 误杀同行的正常中文译文。
   */
  function navMisfit(node, src) {
    const rects = node.getClientRects();
    if (!rects.length) return false;
    if (rects.length > 1) return true;
    // 以原文第一个文字节点的首行为准（图标、徽章的盒子高度与文字不同，不能拿来比）
    const walker = document.createTreeWalker(src, NodeFilter.SHOW_TEXT, {
      acceptNode: function (t) { return !node.contains(t) && t.nodeValue.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT; }
    });
    const first = walker.nextNode();
    if (!first) return false;
    const range = document.createRange();
    range.selectNodeContents(first);
    const line = range.getClientRects()[0];
    if (!line) return false;
    const r = rects[0];
    return r.top >= line.bottom - 2 || r.bottom <= line.top + 2 || isClipped(node, src);
  }

  /* 非导航条里的行内译文是否丑陋换行或被挤成极窄列（用于自动升级为块级堆叠） */
  function inlineWrapped(node, src) {
    if (!node || !node.getClientRects) return false;
    const rects = node.getClientRects();
    if (rects.length > 1) return true;
    const r = node.getBoundingClientRect();
    const cs = css(node);
    const fs = cs ? parseFloat(cs.fontSize) || 14 : 14;
    const lh = cs ? parseFloat(cs.lineHeight) || fs * 1.4 : fs * 1.4;
    // 被 flex 父级块化并压折成多行（如 Dev.to 侧栏按钮两列挤压）
    if (r.height > lh * 1.65 && (node.textContent || '').trim().length <= 16) return true;
    if (src && src.getBoundingClientRect) {
      const p = composedParent(node);
      const pcs = p ? css(p) : null;
      if (pcs && isRowFlow(pcs)) {
        const sr = src.getBoundingClientRect();
        if (sr.height > lh * 1.65) {
          if (r.height > lh * 1.4) return true;
          // 原文自身被挤折成多行，而译文仍横排占在旁边（形成两列挤压按钮）
          if (typeof document.createTreeWalker === 'function' && typeof document.createRange === 'function') {
            const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT, {
              acceptNode: function (t) { return !node.contains(t) && t.nodeValue.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT; }
            });
            const first = walker.nextNode();
            if (first) {
              const rg = document.createRange();
              rg.selectNodeContents(first);
              if (rg.getClientRects().length > 1) return true;
            }
          }
        }
      }
    }
    return false;
  }

  /* 块级译文在横排 flex/grid 里被压成 1–2 字宽的高柱子（如 GitHub 提交栏 29×252px） */
  function narrowPillar(node) {
    if (!node || !node.getBoundingClientRect) return false;
    const r = node.getBoundingClientRect();
    const text = (node.textContent || '').trim();
    if (text.length < 6 || r.width < 1 || r.height < 1) return false;
    const cs = css(node);
    const fs = cs ? parseFloat(cs.fontSize) || 14 : 14;
    const lh = cs ? parseFloat(cs.lineHeight) || fs * 1.4 : fs * 1.4;
    return r.width < Math.max(48, fs * 3.2) && r.height > lh * 3.5;
  }

  function isClamped(cs) {
    if (!cs) return false;
    const c = cs.webkitLineClamp || cs.WebkitLineClamp;
    return !!c && c !== 'none';
  }

  function isOurs(n) {
    return n && n.nodeType === 1 && n.hasAttribute && n.hasAttribute('data-wpt');
  }

  const NON_TEXT_TAGS = new Set([
    'SVG', 'MATH', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'IMG', 'VIDEO', 'AUDIO',
    'CANVAS', 'IFRAME', 'OBJECT', 'EMBED', 'INPUT', 'TEXTAREA', 'SELECT', 'BR', 'HR', 'MJX-CONTAINER'
  ]);

  function cleanVisualLength(text) {
    return visualLength(String(text || '').replace(/\s+/g, ' ').trim());
  }

  /*
   * 文字真正的样式来源：沿着「承载大部分文字」的子元素向下找。
   * 例：<td><span class="titleline"><a>标题</a><span class="site">(域名)</span></span></td>
   * 视觉主体是 <a> 的黑色标题，而不是外层的灰色 —— 即使域名较长占到约一半，仍以主标题为准。
   */
  function typographySource(el) {
    let cur = el;
    for (let depth = 0; depth < 4; depth++) {
      const total = cleanVisualLength(cur.textContent);
      if (!total) return cur;
      let direct = 0, best = null, bestLen = 0, secondLen = 0;
      const kids = cur.childNodes || [];
      for (let i = 0; i < kids.length; i++) {
        const n = kids[i];
        if (n.nodeType === 3) { direct += cleanVisualLength(n.nodeValue); continue; }
        if (n.nodeType !== 1 || isOurs(n) || NON_TEXT_TAGS.has(tagOf(n))) continue;
        if (isHiddenEl(n, css(n))) continue;
        const len = cleanVisualLength(n.textContent);
        if (len > bestLen) { secondLen = bestLen; best = n; bestLen = len; }
        else if (len > secondLen) { secondLen = len; }
      }
      if (!best || direct > total * 0.4 || bestLen < total * 0.48 || (bestLen === secondLen && bestLen < total * 0.6)) return cur;
      cur = best;
    }
    return cur;
  }

  /* 横排容器里承载主要文本（≥60%）的可见子元素 */
  function dominantChild(el, text) {
    const total = cleanVisualLength(text);
    if (!total) return null;
    const kids = el.children || [];
    for (let i = 0; i < kids.length; i++) {
      const k = kids[i];
      if (isOurs(k) || NON_TEXT_TAGS.has(tagOf(k))) continue;
      const kcs = css(k);
      if (isHiddenEl(k, kcs)) continue;
      if (cleanVisualLength(k.textContent) >= total * 0.6) return k;
    }
    return null;
  }

  /*
   * 穿透外层壳（如 <li><a class="btn">Ask Question</a></li>、<li><a style="border-left:...">TOC</a></li>、
   * <li><a>previous</a> |</li>）：当外层没有独立正文文字、全部可见文本落在唯一一个带样式/交互的子盒里时，
   * 把译文放进该子盒内部，保证留在按钮边框、背景色、左竖线和可点击区域之内。
   */
  function soleBoxChild(el, text) {
    const total = cleanVisualLength(text);
    if (!total) return el;
    let cur = el;
    for (let depth = 0; depth < 3; depth++) {
      const kids = cur.childNodes || [];
      let hasDirectWords = false;
      let best = null, bestLen = 0, otherLen = 0;
      for (let i = 0; i < kids.length; i++) {
        const n = kids[i];
        if (n.nodeType === 3) {
          if (/[\p{L}\p{N}]/u.test(n.nodeValue || '')) { hasDirectWords = true; break; }
          continue;
        }
        if (n.nodeType !== 1 || isOurs(n) || NON_TEXT_TAGS.has(tagOf(n))) continue;
        const ncs = css(n);
        if (isHiddenEl(n, ncs)) continue;
        const len = cleanVisualLength(n.textContent);
        if (!len) continue;
        if (len > bestLen) { otherLen += bestLen; best = n; bestLen = len; }
        else { otherLen += len; }
      }
      if (hasDirectWords || !best || otherLen > 2 || bestLen < total * 0.8) break;
      const bcs = css(best);
      if (!bcs || parseFloat(bcs.fontSize) === 0) break;
      if (!(BOX_CONTROL_TAGS.has(tagOf(best)) || hasBoxStyle(bcs) || isRowFlow(bcs))) break;
      cur = best;
    }
    return cur;
  }

  /* 沿横排 flex/grid 容器向下找非横排的主文本子元素（支持多层嵌套，如 GitHub 按钮 inline-flex > grid > block） */
  function unwrapRowFlow(el, text) {
    let cur = el;
    for (let depth = 0; depth < 4; depth++) {
      if (!isRowFlow(css(cur))) break;
      const dom = dominantChild(cur, text);
      if (!dom) break;
      cur = dom;
    }
    return cur;
  }

  /* flex 行内堆叠时计算前导图标宽度，使译文与原文左对齐而非贴到图标下方 */
  function leadingIconIndent(target, tcs) {
    if (tcs && (tcs.justifyContent === 'center' || tcs.textAlign === 'center')) {
      return { center: true, indent: 0 };
    }
    const kids = target.children || [];
    for (let i = 0; i < kids.length; i++) {
      const k = kids[i];
      if (isOurs(k)) continue;
      const kcs = css(k);
      if (isHiddenEl(k, kcs)) continue;
      if (/[\p{L}\p{N}]/u.test(k.textContent || '')) break;
      if (k.getBoundingClientRect) {
        const w = k.getBoundingClientRect().width;
        if (w > 0 && w <= 44) {
          const gap = parseFloat(tcs && tcs.columnGap) || 0;
          const mr = parseFloat(kcs && kcs.marginRight) || 0;
          const ml = parseFloat(kcs && kcs.marginLeft) || 0;
          return { center: false, indent: Math.min(56, Math.round(w + gap + mr + ml)) };
        }
      }
      break;
    }
    return { center: false, indent: 0 };
  }

  /* 为被裁切或丑陋折行的行内译文生成就地堆叠方案 */
  function stackPlan(unit) {
    const el = unit.el;
    if (!el) return null;
    const text = unit.text || '';
    const short = text.indexOf('\n') < 0 && visualLength(text) <= SHORT_TEXT;
    const target = (unit.plan && unit.plan.target && unit.plan.target.isConnected !== false) ? unit.plan.target : unwrapRowFlow(soleBoxChild(el, text), text);
    const tcs = css(target);
    const src = typographySource(target);
    const inner = src !== target ? src : nonZeroFontSource(target) || nonZeroFontSource(el);
    if (tcs && isRowFlow(tcs)) {
      if (tcs.display.indexOf('flex') >= 0) {
        const lead = leadingIconIndent(target, tcs);
        return { mode: 'end', target: target, typo: inner, only: false, flexStack: true, flexCenter: lead.center, flexIndent: lead.indent, compact: short };
      }
      if (tcs.display.indexOf('grid') >= 0) {
        return { mode: 'end', target: target, typo: inner, only: false, gridSpan: true, compact: short };
      }
    }
    return { mode: 'end', target: target, typo: inner, only: false, compact: short };
  }

  /*
   * 决定译文放在哪里、怎么放（只读，不写 DOM）。
   * 返回 { mode: 'end' | 'anchor' | 'inline' | 'sibling', target, typo, ... }
   *   target —— end/inline：追加到其内部；anchor：插在 unit.anchorNode 之后；sibling：插在其后
   *   typo   —— 需要显式复制排版属性的来源元素；null 表示直接继承
   */
  function plan(unit, onlyTranslation) {
    const el = unit.el;
    const text = unit.text || '';
    const short = text.indexOf('\n') < 0 && visualLength(text) <= SHORT_TEXT;
    const nzFont = nonZeroFontSource(el);
    if (unit.kind === 'partial') {
      const a = unit.anchorNode;
      const heading = isHeading(el, null);
      const ecs = css(el);
      if (!onlyTranslation && ecs && isRowFlow(ecs)) {
        const nav = short && inHorizontalNav(el);
        // 纵向侧栏里的「图标块 + 裸文本」flex 链接（如 Dev.to 左侧菜单）：用 flexStack 整洁落到下一行并对齐文字左边
        if (ecs.display.indexOf('flex') >= 0 && !nav && (inVerticalList(el) || !short)) {
          const lead = leadingIconIndent(el, ecs);
          return { mode: 'end', target: el, typo: nzFont, only: false, flexStack: true, flexCenter: lead.center, flexIndent: lead.indent, heading: heading, compact: short };
        }
        // 工具栏 / 按钮里的「图标块 + 短裸文本」flex 容器（如 Stripe View as Markdown）：禁止被压缩成 1 字宽竖柱
        const colGap = parseFloat((ecs.columnGap || ecs.gap) || '0') || 0;
        return {
          mode: a && a.parentNode === el ? 'anchor' : 'end', target: el, typo: nzFont, only: false,
          inline: short && !heading, nav: nav, flexInline: true,
          nowrap: !!(ecs.whiteSpace === 'nowrap'), noInlineGap: colGap > 1, heading: heading, compact: short
        };
      }
      // 夹在块之间的一小段行内文字（标签、徽章）：译文紧跟在同一行，不单独占一行
      return { mode: a && a.parentNode === el ? 'anchor' : 'end', target: el, typo: nzFont, only: !!onlyTranslation,
        inline: short && !onlyTranslation && !heading, heading: heading, compact: short };
    }

    const box = soleBoxChild(el, text);
    const target = unwrapRowFlow(box, text);
    const tcs = css(target);
    const ecs = css(el);
    const src = typographySource(target);
    const inner = src !== target ? src : (nonZeroFontSource(target) || (target === el ? nzFont : null));
    const heading = isHeading(target, src) || isHeading(el, null);

    if (onlyTranslation) return { mode: 'end', target: target, typo: inner, only: true };

    const nav = short && inHorizontalNav(target);

    // 单行省略截断（text-overflow: ellipsis + white-space: nowrap）：保持单行省略并挂悬停提示，绝不炸成高柱子
    if (!nav && (isEllipsisTruncated(tcs) || isEllipsisTruncated(ecs)) && !isRowFlow(tcs)) {
      return { mode: 'end', target: target, typo: inner, only: false, truncate: true, heading: heading, compact: short };
    }

    // 仅在真正需要单行紧凑的场合使用行内模式：横向导航条、多项横排条、独立紧凑按钮/胶囊（排除标题与纵向侧栏）
    const parent = el.parentElement;
    const pcs = parent ? css(parent) : null;
    const strip = short && !heading && (inHorizontalStrip(el, parent, pcs) || (box !== el && inHorizontalStrip(box, box.parentElement, css(box.parentElement))));
    const compactCtl = short && !heading && isCompactControl(target, tcs);

    if (short && !heading && (nav || strip || compactCtl)) {
      if (isRowFlow(tcs)) {
        // 纵向侧栏里的裸文本 flex 链接（如 Dev.to 左侧菜单）不走横排追加，直接落到下方 flexStack
        if (!nav && !strip && inVerticalList(target)) {
          const lead = leadingIconIndent(target, tcs);
          return { mode: 'end', target: target, typo: inner, only: false, flexStack: true, flexCenter: lead.center, flexIndent: lead.indent, compact: true };
        }
        const colGap = parseFloat((tcs && (tcs.columnGap || tcs.gap)) || '0') || 0;
        return {
          mode: 'inline', target: target, typo: inner, only: false, nav: nav,
          flexInline: true, nowrap: !!(tcs && tcs.whiteSpace === 'nowrap'), noInlineGap: colGap > 1
        };
      }
      return {
        mode: 'inline', target: target, typo: inner, only: false, nav: nav,
        nowrap: !!(nav && tcs && tcs.whiteSpace === 'nowrap')
      };
    }

    if (isRowFlow(tcs)) {
      const tParent = target.parentElement;
      const rigid = tParent && RIGID_PARENT.has(tagOf(tParent));
      const keepInside = rigid || BOX_CONTROL_TAGS.has(tagOf(target)) || hasBoxStyle(tcs) || inVerticalList(target);
      if (keepInside && tcs.display.indexOf('flex') >= 0) {
        const lead = leadingIconIndent(target, tcs);
        return { mode: 'end', target: target, typo: inner, only: false, flexStack: true, flexCenter: lead.center, flexIndent: lead.indent, heading: heading, compact: short };
      }
      if (keepInside && tcs.display.indexOf('grid') >= 0) {
        return { mode: 'end', target: target, typo: inner, only: false, gridSpan: true, heading: heading, compact: short };
      }
      if (rigid) return { mode: 'end', target: target, typo: inner, only: false, heading: heading, compact: short };
      return { mode: 'sibling', target: target, typo: inner || src, only: false, heading: heading, compact: short };
    }
    if (isClamped(tcs) && target.parentElement && !RIGID_PARENT.has(tagOf(target.parentElement))) {
      return { mode: 'sibling', target: target, typo: inner || src, only: false, heading: heading, compact: short };
    }
    return { mode: 'end', target: target, typo: inner, only: false, heading: heading, compact: short };
  }

  /* 旧接口：返回 'end' | 'sibling'（'anchor'/'inline' 归入 'end'） */
  function chooseInsertMode(el, forceSibling, unit) {
    const p = plan(unit || { el: el, kind: 'full', text: el.textContent || '' }, !!forceSibling);
    return p.mode === 'sibling' ? 'sibling' : 'end';
  }

  /* 从原文复制排版属性（仅在译文无法继承时使用） */
  function copyTypography(src, dst) {
    const cs = css(src);
    if (!cs) return;
    const s = dst.style;
    s.fontFamily = cs.fontFamily;
    s.fontSize = cs.fontSize;
    s.fontWeight = cs.fontWeight;
    s.fontStyle = cs.fontStyle;
    s.fontVariant = cs.fontVariant;
    s.fontStretch = cs.fontStretch;
    s.fontFeatureSettings = cs.fontFeatureSettings;
    const fsPx = parseFloat(cs.fontSize) || 0;
    const lhPx = parseFloat(cs.lineHeight);
    // 某些页面用 line-height:0 消除列表行距（如 IMDb 演员表），直接复制到带 overflow:hidden 的译文会让译文高度塌成 0px
    s.lineHeight = (cs.lineHeight && !(lhPx >= 0 && fsPx > 0 && lhPx < fsPx * 0.8)) ? cs.lineHeight : 'normal';
    s.letterSpacing = cs.letterSpacing;
    s.wordSpacing = cs.wordSpacing;
    s.textTransform = cs.textTransform;
    s.textIndent = cs.textIndent;
    s.color = cs.color;
    s.textAlign = cs.textAlign;
    s.direction = cs.direction;
    s.textShadow = cs.textShadow === 'none' ? 'none' : cs.textShadow;
  }

  /* 标记样式：全部由 currentColor 派生，跟随网站配色 / 深色模式 */
  function applyMark(node, style, inline) {
    const s = node.style;
    switch (style) {
      case 'underline':
        s.textDecorationLine = 'underline';
        s.textDecorationStyle = 'dashed';
        s.textDecorationColor = 'color-mix(in srgb, currentColor 38%, transparent)';
        s.textDecorationThickness = '1px';
        s.textUnderlineOffset = '0.28em';
        break;
      case 'border':
        s.borderInlineStart = '2px solid color-mix(in srgb, currentColor 28%, transparent)';
        s.paddingInlineStart = inline ? '0.4em' : '0.75em';
        break;
      case 'background':
        s.backgroundColor = 'color-mix(in srgb, currentColor 7%, transparent)';
        s.borderRadius = '0.3em';
        s.padding = inline ? '0 0.3em' : '0.2em 0.45em';
        s.boxDecorationBreak = 'clone';
        s.webkitBoxDecorationBreak = 'clone';
        break;
      case 'dim':
        s.opacity = '0.72';
        break;
      default:
        break;
    }
  }

  /*
   * 创建译文节点。p 为 plan() 结果；缺省时按「独立块 + 复制排版」处理（兼容旧调用）。
   */
  function create(srcEl, text, settings, p) {
    const pl = p || { mode: 'sibling', target: srcEl, typo: srcEl };
    const inline = pl.mode === 'inline' || !!pl.inline;
    const node = makeEl(TAG);
    node.className = 'wpt-translation';
    node.setAttribute('data-wpt', '1');
    node.setAttribute('dir', 'auto');
    node.setAttribute('translate', 'no');
    if (settings && settings.targetLang) node.setAttribute('lang', settings.targetLang);
    const s = node.style;
    const gap = pl.heading ? '0.22em' : pl.compact ? '0.16em' : '0.35em';
    s.display = inline ? 'inline' : 'block';
    // 仅译文：原文已隐藏，译文独占位置，不再需要与原文之间的间隔
    s.margin = pl.only ? '0' : inline ? (pl.noInlineGap ? '0' : '0 0 0 0.38em') : (gap + ' 0 0 0');
    s.padding = '0';
    s.border = '0';
    s.backgroundColor = 'transparent';
    s.boxSizing = 'border-box';
    s.maxWidth = '100%';
    s.whiteSpace = pl.truncate || (inline && pl.nowrap) ? 'nowrap' : inline ? 'normal' : 'pre-wrap';
    s.overflowWrap = 'break-word';
    s.wordBreak = 'break-word';
    s.unicodeBidi = 'isolate';
    s.float = 'none';
    s.position = 'static';
    if (pl.flexInline) s.flexShrink = '0';
    if (pl.flexStack) {
      s.flex = '0 0 100%';
      s.width = '100%';
      s.minWidth = '0';
      if (pl.flexCenter) s.textAlign = 'center';
      else if (pl.flexIndent > 0) s.paddingInlineStart = pl.flexIndent + 'px';
    }
    if (pl.gridSpan) s.gridColumn = '1 / -1';
    if (pl.typo) copyTypography(pl.typo, node);
    if (pl.mode === 'sibling' && pl.target) {
      // 译文在原文之外：用负 margin 抵消原文下边距（折叠或不折叠结果相同），再把下边距还给下一段
      const cs = css(pl.target);
      const mb = cs && cs.marginBottom && cs.marginBottom !== 'auto' ? cs.marginBottom : '0px';
      s.marginTop = 'calc(' + gap + ' - ' + mb + ')';
      s.marginBottom = mb;
    }
    if (pl.truncate) {
      s.overflow = 'hidden';
      s.textOverflow = 'ellipsis';
      node.setAttribute('title', text);
    }
    if (pl.lines) {
      s.display = '-webkit-box';
      s.webkitBoxOrient = 'vertical';
      s.webkitLineClamp = String(pl.lines);
      s.overflow = 'hidden';
    }
    applyMark(node, settings ? settings.markStyle : 'none', inline);
    node.textContent = text;
    return node;
  }

  /*
   * 插入译文。第三个参数可以是 plan() 结果，也可以是布尔值 forceSibling（旧接口）。
   * 返回实际使用的方式：'anchor' | 'end' | 'inline' | 'sibling'，失败返回 null。
   */
  function insert(node, unit, p) {
    const el = unit.el;
    if (!el || !el.isConnected) return null;
    const pl = p && typeof p === 'object' ? p : plan(unit, !!p);
    if (pl.mode === 'anchor') {
      const a = unit.anchorNode;
      if (a && a.parentNode) { inheritSlot(node, a); a.parentNode.insertBefore(node, a.nextSibling); return 'anchor'; }
      el.appendChild(node);
      return 'end';
    }
    const target = pl.target && pl.target.isConnected !== false ? pl.target : el;
    if (pl.mode === 'sibling') {
      const parent = target.parentNode;
      if (!parent) return null;
      inheritSlot(node, target);
      // 同一容器里多段都放到容器之后：排在已放过去的译文后面，保持阅读顺序
      let ref = target.nextSibling;
      if (pl.stack) while (ref && isOurs(ref)) ref = ref.nextSibling;
      parent.insertBefore(node, ref);
      return 'sibling';
    }
    const dst = NON_TEXT_TAGS.has(tagOf(target)) ? el : target;
    if (NON_TEXT_TAGS.has(tagOf(dst))) return null;
    if (pl.flexStack && dst.style) {
      if (!unit.styled) unit.styled = [];
      unit.styled.push([dst, 'flexWrap', dst.style.flexWrap]);
      dst.style.flexWrap = 'wrap';
    }
    // 追加进影子宿主：宿主的子节点只有分配到 slot 才显示，跟随最后一个子元素进同一个 slot
    if (dst.shadowRoot || (NS.Extractor && NS.Extractor.shadowOf && NS.Extractor.shadowOf(dst))) inheritSlot(node, lastLightChild(dst));
    dst.appendChild(node);
    return pl.mode === 'inline' ? 'inline' : 'end';
  }

  function restoreStyles(styled) {
    if (!styled) return;
    for (let i = styled.length - 1; i >= 0; i--) {
      try { styled[i][0].style[styled[i][1]] = styled[i][2]; } catch (e) {}
    }
  }

  const DOM_API = globalThis.chrome && chrome.dom && typeof chrome.dom.openOrClosedShadowRoot === 'function'
    ? chrome.dom.openOrClosedShadowRoot : null;
  function lastLightChild(el) {
    for (let c = el.lastElementChild; c; c = c.previousElementSibling) if (!isOurs(c)) return c;
    return null;
  }

  /* 原文是投影进具名 slot 的宿主子元素时，译文必须进同一个 slot，否则不会显示 */
  function inheritSlot(node, ref) {
    const slot = ref && ref.nodeType === 1 ? ref.getAttribute('slot') : null;
    if (slot) node.setAttribute('slot', slot);
  }

  /*
   * 译文是否「放不下」：原文在某个祖先的范围内，译文却超出该祖先底边或被横向裁切。
   * 正常流里的块级子元素超出祖先，说明祖先高度是定死的——
   *   overflow 非 visible：译文被截掉（横向导航条、限高卡片、窄侧栏）；
   *   overflow visible：译文溢出去压在后面的内容上（如维基百科横幅里定高的副标题）。
   * 原文本身也在范围之外的（可滚动侧栏里靠下的条目）只是需要滚动，不算。
   */
  function isClipped(node, src) {
    return !!clipBox(node, src);
  }

  /* 同上，返回让译文放不下的那个定高 / 裁切祖先 */
  function clipBox(node, src) {
    const r = node.getBoundingClientRect();
    if (r.width < 1 || r.height < 1 || !src || !src.getBoundingClientRect) return null;
    const sr = src.getBoundingClientRect();
    let floating = false;
    for (let a = composedParent(node), d = 0; a && d < 12; a = composedParent(a), d++) {
      if (a === document.body || a === document.documentElement) break;
      const cs = css(a);
      // 仅跳过纯 inline（无盒高裁切）；inline-block / inline-flex / inline-grid 可设置固定高度与 overflow:hidden（如 Coursera 折叠简介）
      if (!cs || cs.display === 'contents' || cs.display === 'inline') continue;
      // 内部可滚动容器（如聊天窗口、文档主栏、侧边栏）与 body 一样属于视口滚动区域，滚到下方就能看到，不算被截断
      const vScroll = (cs.overflowY === 'auto' || cs.overflowY === 'scroll') && a.scrollHeight > a.clientHeight + 2;
      // 浮层（绝对 / 固定定位）之外的祖先不随它撑高：只有真正裁切内容的才算
      if (floating && cs.overflowX === 'visible' && cs.overflowY === 'visible') continue;
      const ar = a.getBoundingClientRect();
      if (cs.position === 'absolute' && absLabelOverflow(a, cs, ar, node)) return a;
      const clipX = cs.overflowX && cs.overflowX !== 'visible' && cs.overflowX !== 'auto' && cs.overflowX !== 'scroll';
      if (clipX && sr.left < ar.right - 2 && r.right > ar.right + 2) return a;
      if (vScroll) break;
      if (sr.top >= ar.bottom - 2) return null;
      if (r.bottom > ar.bottom + 2) return a;
      if (cs.position === 'absolute' || cs.position === 'fixed') floating = true;
    }
    return null;
  }

  /*
   * 绝对定位的小标签（GitHub 贡献图的 Mon / Wed / Fri：贴在 11px 高的表格行上、bottom 锚定）：
   * 译文换行后标签向上或向下长出锚点格子、或在同一行向右伸出去，压到相邻的行和格子上；正常流里的溢出检查看不出来。
   * 只认「标签与锚点重叠、文字很短、去掉译文时并不超出」的情形，本来就比锚点大的下拉菜单、浮层卡片不受影响。
   */
  function absLabelOverflow(a, cs, ar, node) {
    const op = a.offsetParent;
    if (!op || op === document.body || visualLength(a.textContent) > SHORT_TEXT * 2) return false;
    const or = op.getBoundingClientRect();
    const tv = Math.max(4, (parseFloat(cs.lineHeight) || (parseFloat(cs.fontSize) || 16) * 1.3) / 2);
    const out = function (b) {
      return b.top < or.bottom - 2 && b.bottom > or.top + 2 &&
        (b.top < or.top - tv || b.bottom > or.bottom + tv || b.left < or.left - 4 || b.right > or.right + 4);
    };
    if (!out(ar)) return false;
    const prev = node.style.display;
    node.style.display = 'none';
    const before = a.getBoundingClientRect();
    node.style.display = prev;
    return !out(before);
  }

  /*
   * 居中错觉：容器继承了 text-align:center，但宽度是原文那一行撑出来的（浮动 / 行内块 / 绝对定位的收缩包裹），
   * 原文看起来是左对齐，比它短的译文却缩进到中间（GitHub 贡献图下的「Learn how we count contributions」）。
   * 只改单行原文、无底色无边框的普通文字；按钮式的胶囊保持居中。
   */
  function centeredMisfit(node, src) {
    const ncs = css(node);
    if (!ncs || !/center$/.test(ncs.textAlign) || !src || !src.getBoundingClientRect) return false;
    let c = composedParent(node);
    while (c && /^inline/.test((css(c) || {}).display || '')) c = composedParent(c);
    if (!c || c === document.body) return false;
    const ccs = css(c);
    const cw = c.clientWidth - (parseFloat(ccs.paddingLeft) || 0) - (parseFloat(ccs.paddingRight) || 0);
    const sr = src.getBoundingClientRect(), nr = node.getBoundingClientRect();
    const lh = parseFloat(ncs.lineHeight) || (parseFloat(ncs.fontSize) || 16) * 1.4;
    const sh = src.contains(node) ? sr.height - nr.height - (parseFloat(ncs.marginTop) || 0) : sr.height;   // 只量原文那部分
    if (cw < 20 || sr.width < cw - 2 || sh > lh * 1.6) return false;
    if (nr.height > lh * 1.6) return false;        // 译文本身多行：居中与否差别不大
    for (let e = src; e && e !== c.parentNode; e = composedParent(e)) {
      if (e.matches && e.matches('button,[role="button"]')) return false;
      const ecs = css(e);
      if (ecs && (!/^(transparent|rgba\(0, 0, 0, 0\))$/.test(ecs.backgroundColor) || parseFloat(ecs.borderTopWidth) > 0 || parseFloat(ecs.borderBottomWidth) > 0)) return false;
    }
    return true;
  }

  /*
   * 长段落放不下（限高的摘要预览、line-clamp 卡片）：把译文放到定高容器之后，
   * 并截成与原文露出部分相同的行数 —— 读者看到的是「原文预览 + 译文预览」，而不是没有译文。
   * 只在容器像一块「预览」时这样做：不太高、文字不多、父元素按块排布（放进 flex/grid 行会多出一格）。
   */
  const PREVIEW_MAX_TEXT = 3000;
  const CLAMPED_PREVIEW_MAX_TEXT = 10000;
  const INTERACTIVE_SEL = 'a,button,label,summary,[role="button"],[role="link"],[role="tab"],[role="menuitem"]';

  function sourceVisualLength(box) {
    let total = visualLength(box.textContent);
    if (box.querySelectorAll) {
      const ours = box.querySelectorAll('[data-wpt]');
      for (let i = 0; i < ours.length; i++) total -= visualLength(ours[i].textContent);
    }
    return Math.max(0, total);
  }

  function afterClipPlan(unit, box, allowShort) {
    const el = unit.el;
    const text = unit.text || '';
    if (!allowShort && text.indexOf('\n') < 0 && visualLength(text) <= SHORT_TEXT) return null;     // 短标签先试行内
    const parent = box && composedParent(box);
    if (!parent || parent === document.documentElement || !el || !box.contains(el)) return null;
    // 链接、按钮里的短文案搬到外面就脱离了原来的可点区域，宁可不显示
    if (allowShort && (box.closest(INTERACTIVE_SEL) || el.closest(INTERACTIVE_SEL))) return null;
    if (RIGID_PARENT.has(tagOf(parent)) || isRowFlow(css(parent)) || inHorizontalNav(box)) return null;
    const bcs = css(box);
    if (bcs && (bcs.position === 'absolute' || bcs.position === 'fixed')) return null;   // 浮在别处的盒子，放其后会落到不相干的位置
    const br = box.getBoundingClientRect();
    // 高度过小的折叠容器（如关闭态的 <sl-details> 抽屉）：原文并未露出，不应把隐藏译文搬到容器外面
    if (br.height < 16 || br.height > Math.max(240, (globalThis.innerHeight || 800) * 0.5)) return null;
    const clippedOverflow = !!(bcs && !(bcs.overflowY === 'visible' && bcs.overflowX === 'visible'));
    const maxText = clippedOverflow ? CLAMPED_PREVIEW_MAX_TEXT : PREVIEW_MAX_TEXT;
    if (sourceVisualLength(box) > maxText) return null;
    const src = typographySource(el);
    let lines = 0;
    if (clippedOverflow) {
      const scs = css(src);
      const fs = scs ? parseFloat(scs.fontSize) || 16 : 16;
      const lh = scs ? parseFloat(scs.lineHeight) || fs * 1.4 : fs * 1.4;
      const shown = br.bottom - el.getBoundingClientRect().top;
      if (shown < 12) return null;
      lines = Math.max(2, Math.min(8, Math.round(shown / lh)));
    }
    return { mode: 'sibling', target: box, typo: src, only: false, stack: true, lines: lines };
  }

  function composedParent(n) {
    const p = n.parentNode;
    if (p && p.nodeType === 11 && p.host) return p.host;
    return p && p.nodeType === 1 ? p : null;
  }

  /* ---------------- 仅译文：隐藏 / 还原原文节点 ---------------- */
  function hideOriginal(unit, node) {
    const el = unit.el;
    if (!el) return null;
    const saved = [];
    // 若译文落在 el 内部的子盒（如 <li><a>译文</a></li>）中，沿祖先链逐层隐藏原文兄弟，不把译文自身连同父盒隐藏
    if (unit.kind !== 'partial' && node && node.parentNode && node.parentNode !== el &&
        typeof el.contains === 'function' && el.contains(node)) {
      const keep = new Set();
      for (let c = node; c && c !== el; c = c.parentNode) keep.add(c);
      for (let host = node.parentNode; host; host = host === el ? null : host.parentNode) {
        const list = Array.prototype.slice.call(host.childNodes || []);
        for (let i = 0; i < list.length; i++) {
          const n = list[i];
          if (!n || n === node || keep.has(n) || n.parentNode !== host) continue;
          if (n.nodeType === 3) {
            if (!n.nodeValue || !n.nodeValue.trim()) continue;
            saved.push([n, 't', n.nodeValue]);
            n.nodeValue = '';
          } else if (n.nodeType === 1 && !isOurs(n)) {
            // 保留图标等非文本元素，让按钮/侧栏保留图标外观
            if (NON_TEXT_TAGS.has(tagOf(n)) || !/[\p{L}\p{N}]/u.test(n.textContent || '')) continue;
            saved.push([n, 'e', n.style.display]);
            n.style.display = 'none';
          }
        }
      }
      return saved;
    }
    const list = unit.kind === 'partial' && unit.nodes ? unit.nodes : Array.prototype.slice.call(el.childNodes);
    for (let i = 0; i < list.length; i++) {
      const n = list[i];
      if (!n || n === node || n.parentNode !== el) continue;
      if (n.nodeType === 3) {
        if (!n.nodeValue || !n.nodeValue.trim()) continue;
        saved.push([n, 't', n.nodeValue]);
        n.nodeValue = '';
      } else if (n.nodeType === 1 && !isOurs(n)) {
        saved.push([n, 'e', n.style.display]);
        n.style.display = 'none';
      }
    }
    return saved;
  }

  function showOriginal(saved) {
    if (!saved) return;
    for (let i = 0; i < saved.length; i++) {
      const n = saved[i][0];
      if (saved[i][1] === 't') {
        // 页面框架若已写入新文本，则不覆盖
        if (n.nodeValue === '') n.nodeValue = saved[i][2];
      } else {
        try { n.style.display = saved[i][2]; } catch (e) {}
      }
    }
  }

  /* ---------------- 动效 ---------------- */
  function reducedMotion() {
    try { return !!(globalThis.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches); }
    catch (e) { return false; }
  }

  /* 加载指示：一个跟随文字颜色的细圈，放在原文末尾，译文到达时原地替换 */
  function createLoader() {
    const n = makeEl(TAG);
    n.className = 'wpt-loading';
    n.setAttribute('data-wpt', '1');
    n.setAttribute('aria-hidden', 'true');
    const s = n.style;
    s.display = 'inline-block';
    s.width = '0.72em';
    s.height = '0.72em';
    s.margin = '0 0 0 0.45em';
    s.padding = '0';
    s.verticalAlign = '-0.06em';
    s.border = '0.11em solid color-mix(in srgb, currentColor 22%, transparent)';
    s.borderTopColor = 'color-mix(in srgb, currentColor 70%, transparent)';
    s.borderRadius = '50%';
    s.boxSizing = 'border-box';
    s.opacity = '0';
    s.pointerEvents = 'none';
    if (typeof n.animate === 'function') {
      try {
        n.animate([{ opacity: 0 }, { opacity: 0.8 }], { duration: 260, delay: 120, fill: 'forwards', easing: 'ease-out' });
        if (!reducedMotion()) n.animate([{ transform: 'rotate(0turn)' }, { transform: 'rotate(1turn)' }], { duration: 850, iterations: Infinity });
      } catch (e) { s.opacity = '0.8'; }
    } else s.opacity = '0.8';
    return n;
  }

  function insertLoader(loader, unit, p) {
    if (!p || p.mode === 'sibling') return false;
    return !!insert(loader, unit, { mode: p.mode === 'anchor' ? 'anchor' : 'inline', target: p.target });
  }

  /* 入场：轻微上浮 + 淡入 + 去模糊；delay 用于同一批次内按阅读顺序错峰 */
  function animate(node, delay) {
    if (!node || typeof node.animate !== 'function' || reducedMotion()) return;
    try {
      node.animate(
        [
          { opacity: 0, transform: 'translateY(0.35em)', filter: 'blur(2px)' },
          { opacity: 1, transform: 'none', filter: 'none' }
        ],
        { duration: 380, delay: delay || 0, easing: 'cubic-bezier(.2,.75,.25,1)', fill: 'backwards' }
      );
    } catch (e) {}
  }

  NS.Renderer = {
    TAG: TAG,
    plan: plan,
    stackPlan: stackPlan,
    create: create,
    insert: insert,
    animate: animate,
    createLoader: createLoader,
    insertLoader: insertLoader,
    isClipped: isClipped,
    clipBox: clipBox,
    centeredMisfit: centeredMisfit,
    afterClipPlan: afterClipPlan,
    navMisfit: navMisfit,
    inlineWrapped: inlineWrapped,
    narrowPillar: narrowPillar,
    hideOriginal: hideOriginal,
    showOriginal: showOriginal,
    restoreStyles: restoreStyles,
    copyTypography: copyTypography,
    chooseInsertMode: chooseInsertMode,
    typographySource: typographySource,
    reducedMotion: reducedMotion
  };
})();
