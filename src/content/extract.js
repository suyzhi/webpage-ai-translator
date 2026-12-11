/*
 * 内容抽取：把页面切分成「段落级翻译单元」。
 *
 * 算法（单次 O(n) 遍历，读写分离，不触发布局抖动）：
 *   1. 自顶向下遍历，用 getComputedStyle 判定块级 / 行内；
 *   2. 无块级子元素的元素 => 叶子块，整段文本作为一个翻译单元；
 *   3. 同时含块级子元素与行内文本的混合元素 => 行内部分单独作为一个单元，
 *      插入锚点定在最后一个行内节点之后（位置恰好在该段文字下方）；
 *   4. 纯行内元素不单独成单元，其文本并入所属块，保证句子完整、语义不割裂；
 *   5. 过滤：不可见 / 代码块 / 输入控件 / 已是目标语言 / 纯数字符号 / 过短。
 */
(function () {
  'use strict';
  const NS = globalThis.WPT || (globalThis.WPT = /** @type {any} */ ({}));
  if (NS.Extractor) return;
  const U = NS.util;

  function tagOf(el) {
    return el && el.tagName ? el.tagName.toUpperCase() : '';
  }

  const HARD_SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'PRE', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION',
    'OPTGROUP', 'SVG', 'MATH', 'CANVAS', 'IFRAME', 'OBJECT', 'EMBED', 'VIDEO', 'AUDIO', 'MAP',
    'AREA', 'HEAD', 'TITLE', 'META', 'LINK', 'BASE', 'TRACK', 'SOURCE', 'MJX-CONTAINER'
  ]);

  /* 这些行内元素不单独成单元，但其文本会并入所属块，避免句子被截断 */
  const INLINE_SOFT_SKIP = new Set(['CODE', 'KBD', 'SAMP', 'VAR', 'CITE', 'ABBR']);

  // katex / hljs 仅按完整类名匹配，避免文章外层标注 has-katex / katex-loaded / hljs-theme-dark 时误杀整篇正文；
  // 裸 class="highlight" 常见于新闻 / 博客的重点提示框，只有确实包着代码块（<pre> / 行号）且不含正文段落时才跳过
  const SKIP_CLASS_RE = /(^|[-_\s])(wpt-translation|wpt-ignore|monaco-editor|CodeMirror|cm-editor|ace_editor|mwe-math-element|blob-code|linenumber)([-_\s]|$)|(^|\s)(hljs|katex|katex-display|katex-mathml|katex-html|highlight-source-[\w-]+|highlighter-rouge)(\s|$)/i;
  const PLAIN_HIGHLIGHT_RE = /(^|\s)highlight(\s|$)/i;
  // MathJax 渲染产物的类名区分大小写（MathJax / MathJax_Display）；小写的 "mathjax" 只是「本块含公式、待渲染」的标记，
  // 例如 arXiv 摘要 <blockquote class="abstract mathjax">，不能整块跳过
  const MATHJAX_CLASS_RE = /(^|\s)MathJax(_\w+)?(\s|$)/;
  const OPT_OUT_CLASS_RE = /(^|[-_\s])(notranslate|no-?translate|skiptranslate)([-_\s]|$)/i;
  const SKIP_ID_RE = /^wpt-/i;
  const OPT_OUT_ID_RE = /^(?:notranslate|no-?translate)/i;
  const APP_SHELL_BLOCKS = 'p,li,h1,h2,h3,h4,article,section,blockquote,[role="article"]';
  const optOutCache = new WeakMap();

  function isCodeHighlight(el, cls) {
    if (!PLAIN_HIGHLIGHT_RE.test(cls)) return false;
    const tag = tagOf(el);
    if (tag === 'PRE' || tag === 'CODE') return true;
    if (!el.querySelector) return false;
    if (el.querySelector('p, h1, h2, h3, h4, article, blockquote')) return false;
    return !!el.querySelector('pre, .linenos, .lineno');
  }

  /*
   * 判断是否为包裹整页 / 应用主体的外壳容器（常见于 React / Vue / Next.js / 社交 / 办公应用）：
   * 这类外壳常挂着 translate="no" / class="notranslate" / lang="zh-CN"（界面语言），
   * 不能因此整页跳过；其内部具体元素上的声明仍然生效。
   */
  function isAppShell(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el === document.body || el === document.documentElement) return true;
    const textLen = (el.textContent || '').trim().length;
    if (textLen > 200 && el.querySelectorAll && el.querySelectorAll(APP_SHELL_BLOCKS).length >= 3) return true;
    // 全 div 结构的现代 SPA（无 <p>/<li>/<article>）：多块子容器或占据整页主体文本
    if (textLen > 200 && el.childElementCount >= 3) return true;
    if (textLen >= 100 && el.childElementCount >= 2 && document.body) {
      const bodyLen = (document.body.textContent || '').trim().length;
      if (bodyLen > 0 && textLen >= bodyLen * 0.6) return true;
    }
    const hasShadow = !!shadowOf(el);
    if (hasShadow || textLen > 120) {
      try {
        const r = el.getBoundingClientRect();
        const vw = globalThis.innerWidth || 1000;
        const vh = globalThis.innerHeight || 700;
        if (r.width >= vw * 0.5 && r.height >= vh * 0.35 && (hasShadow || el.childElementCount >= 2 || textLen > 200)) return true;
      } catch (e) {}
    }
    return false;
  }

  /*
   * 页面声明「不要翻译」（translate="no" / class="notranslate"）：
   * 对具体元素（代码、人名、某一段）照常尊重；对外壳容器忽略，避免整页无法翻译。
   */
  function optsOut(el) {
    const cls = el.className;
    const flagged = (el.getAttribute && el.getAttribute('translate') === 'no') ||
      (typeof cls === 'string' && cls && OPT_OUT_CLASS_RE.test(cls)) ||
      (typeof el.id === 'string' && el.id && OPT_OUT_ID_RE.test(el.id));
    if (!flagged) return false;
    let v = optOutCache.get(el);
    if (v === undefined) {
      v = !isAppShell(el);
      optOutCache.set(el, v);
    }
    return v;
  }

  const TABLE_STRUCT = new Set(['TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'COLGROUP', 'UL', 'OL', 'DL', 'SELECT', 'MENU']);
  const CELL_LIKE = new Set(['TD', 'TH', 'LI', 'DT', 'DD', 'CAPTION', 'SUMMARY', 'FIGCAPTION']);
  const CONTENT_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'P', 'LI', 'TD', 'TH', 'DD', 'DT', 'FIGCAPTION', 'SUMMARY', 'BLOCKQUOTE']);
  /* HTML 规范允许挂载 ShadowRoot 的标准标签（避免对 SVG / SCRIPT 等调用 chrome.dom 抛异常） */
  const SHADOW_HOST_TAGS = new Set([
    'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BODY', 'DIV', 'FOOTER',
    'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'MAIN', 'NAV', 'P', 'SECTION', 'SPAN'
  ]);

  const MAX_UNITS = 5000;
  const MAX_DEPTH = 200;
  const MAX_HIDDEN_TRACK = 2500;
  const INLINE_BLOCK_MIN_TEXT = 20;   // 视觉长度阈值（约 10 个汉字 / 20 个西文字符）

  function isHardSkip(el) {
    const tag = tagOf(el);
    if (HARD_SKIP_TAGS.has(tag)) return true;
    if (el.hasAttribute && el.hasAttribute('data-wpt')) return true;
    if (el.isContentEditable) return true;
    const cls = el.className;
    if (typeof cls === 'string' && cls && (SKIP_CLASS_RE.test(cls) || MATHJAX_CLASS_RE.test(cls) || isCodeHighlight(el, cls))) return true;
    const id = el.id;
    if (typeof id === 'string' && id && SKIP_ID_RE.test(id)) return true;
    if (optsOut(el)) return true;
    return false;
  }

  /*
   * 「仅屏幕阅读器可见」的文字（.sr-only、跳转链接、图标按钮的隐藏标签）：checkVisibility 认为可见，
   * 但用户看不到。翻译它们白花 token，译文还会作为可见的兄弟节点冒出来（如维基百科 ☰ 图标下的零散译文）。
   * 识别常见写法：绝对定位 + 零面积 clip / clip-path: inset(50%) / 1px 尺寸且裁切溢出。
   */
  const CLIP_RECT_RE = /rect\(\s*(-?[\d.]+)px[\s,]+(-?[\d.]+)px[\s,]+(-?[\d.]+)px[\s,]+(-?[\d.]+)px\s*\)/;
  function visuallyHidden(cs) {
    if (cs.position !== 'absolute' && cs.position !== 'fixed') return false;
    const m = cs.clip && cs.clip !== 'auto' ? CLIP_RECT_RE.exec(cs.clip) : null;
    if (m && (Number(m[3]) <= Number(m[1]) || Number(m[2]) <= Number(m[4]))) return true;   // top>=bottom 或 left>=right
    if (cs.clipPath && /^inset\(\s*(50|100)%/.test(cs.clipPath)) return true;
    return cs.overflow !== 'visible' && parseFloat(cs.width) <= 1 && parseFloat(cs.height) <= 1;
  }

  function isVisible(el) {
    if (el.hasAttribute && el.hasAttribute('hidden')) return false;
    // 虚拟列表的离屏占位（如 Mastodon：固定高度 + overflow:hidden + opacity:0，内部是原始 HTML 文本）。
    // 需要「透明」且「裁切或 aria-hidden」同时成立 —— 单独的 opacity:0 可能是滚动入场动画的初始状态。
    try {
      const cs = getComputedStyle(el);
      // display:contents 自身不产生盒子，checkVisibility / getClientRects 恒为「不可见」；
      // 可见性交给子元素逐个判定（MDN、Next.js、Reddit、BBC 等把整个 <main> 包在这种元素里）
      if (cs.display === 'contents') return true;
      if (visuallyHidden(cs)) return false;
      if (cs.opacity === '0' && (cs.overflow === 'hidden' || cs.overflow === 'clip' ||
          (el.getAttribute && el.getAttribute('aria-hidden') === 'true'))) return false;
    } catch (e) { /* 继续 */ }
    if (typeof el.checkVisibility === 'function') {
      try { return el.checkVisibility({ visibilityProperty: true }); } catch (e) { /* 继续降级 */ }
    }
    return el.getClientRects().length > 0;
  }

  const HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);

  function isStrictBlock(el, cs) {
    if (HEADING_TAGS.has(tagOf(el))) return true;
    const d = cs.display;
    return d === 'block' || d === 'flow-root' || d === 'list-item' || d === 'flex' || d === 'grid' ||
      d === 'table' || d === 'table-row' || d === 'table-row-group' || d === 'table-header-group' ||
      d === 'table-footer-group' || d === 'table-cell' || d === 'table-caption';
  }

  function isBlockish(el, cs) {
    const d = cs.display;
    // display:contents 的包装层自身不产生盒子，按容器处理（向内遍历），否则会把里面的按钮、段落拼成一句
    if (d === 'contents') return el.childElementCount > 0;
    if (isStrictBlock(el, cs)) return true;
    if (d === 'inline-block' || d === 'inline-flex' || d === 'inline-grid' || d === 'inline-table') {
      // 卡片式 inline-block：有子元素且文本足够长才当作独立块，
      // 否则会把导航按钮、徽章切成一堆碎块。
      // 用视觉长度（CJK 记 2）而非字符数，中日韩页面才不会因为阈值过高而被合并成大段。
      if (!el.childElementCount) return false;
      return U.visualLength(el.textContent) >= INLINE_BLOCK_MIN_TEXT;
    }
    return false;
  }

  /* 收集行内文本（含 <br> 换行），跳过硬过滤元素与不可见元素 */
  /*
   * 相邻的两个「独立」行内元素（链接、按钮、inline-block 徽章）之间没有空白时补一个空格：
   * 页脚链接、标签列表在视觉上靠 CSS 间距 / 伪元素分隔，直接拼接会变成「AboutStatusPrivacy」。
   * 普通 <span> 之间不补（它们可能是被高亮拆开的同一个单词）。
   */
  const SEPARATE_TAGS = new Set(['A', 'BUTTON', 'LABEL', 'IMG']);
  function separate(el) {
    if (SEPARATE_TAGS.has(tagOf(el))) return true;
    try { return getComputedStyle(el).display !== 'inline'; } catch (e) { return false; }
  }
  function pushGap(out, prev, n) {
    if (!prev || prev.nodeType !== 1 || !(separate(prev) || separate(n))) return;
    const last = out.length ? out[out.length - 1] : '';
    if (last && !/\s$/.test(last)) out.push(' ');
  }

  /*
   * 按「显示出来的样子」取子节点：行内宿主读影子树；<slot> 在 slots=true 时读投影进来的节点。
   * slots=false 的场景（块级宿主的影子树里）投影内容由宿主的普通子节点那一路单独抽取，这里跳过以免重复。
   */
  function childList(node, slots, lightOnly) {
    if (!lightOnly && node.nodeType === 1) {
      const sr = shadowOf(node);
      if (sr) return sr.childNodes;
      if (tagOf(node) === 'SLOT') {
        const assigned = node.assignedNodes({ flatten: true });
        if (assigned.length) return slots ? assigned : [];
      }
    }
    return node.childNodes;
  }

  /*
   * 源码里的换行只有在 white-space 保留换行（pre / pre-wrap / pre-line）时才显示；
   * 默认的 normal 下它只是排版用的空白，当成空格，否则译文（pre-wrap）会凭空多出空行。
   */
  function textValue(t) {
    const v = t.nodeValue;
    if (v.indexOf('\n') < 0) return v;
    const p = t.parentElement;
    let ws = 'normal';
    try { ws = p ? getComputedStyle(p).whiteSpace : 'normal'; } catch (e) { /* 忽略 */ }
    return ws === 'normal' || ws === 'nowrap' ? v.replace(/\n/g, ' ') : v;
  }

  /*
   * 句子里标了 translate="no" / notranslate 的行内片段（Sphinx 给每个行内代码都加 notranslate：
   * <code class="docutils literal notranslate">+</code>）意思是「这几个字别翻」，不是「当它不存在」：
   * 原样保留在句子里，否则送去翻译的是「the operators , , and can be used」，译文同样缺字。
   */
  const VERBATIM = '\u2063';                 // 标记原样保留的片段，建单元时据此判断「除此之外还有没有要翻的字」
  const VERBATIM_RE = /\u2063[^\u2063]*\u2063/g;
  function keepVerbatim(n) {
    if (HARD_SKIP_TAGS.has(tagOf(n)) || !optsOut(n)) return false;
    const t = n.textContent || '';
    if (!t.trim() || t.length > 200) return false;
    let cs = null;
    try { cs = getComputedStyle(n); } catch (e) { return false; }
    return /^inline/.test(cs.display) && isVisible(n);
  }

  /* 字号为 0 的元素里的文字看不见（Notion 帮助中心的卡片：标题文字设 font-size:0，显示的是图片）；子元素可以重设字号，只管直接文字 */
  function zeroFont(el) {
    if (!el || el.nodeType !== 1) return false;
    try { return parseFloat(getComputedStyle(el).fontSize) === 0; } catch (e) { return false; }
  }

  /*
   * 仅对开放影子宿主（el.shadowRoot）检查 assignedSlot（closed 影子树按规范 assignedSlot 恒为 null，不可据此跳过）：
   *  1) 未分配到任何 slot 的宿主子节点不会被浏览器渲染；
   *  2) 虽分配到 slot，但该 slot 位于隐藏或高度为 0 且 overflow 裁切的影子容器内（如关闭态的 <sl-details>），同样不可见。
   */
  function isHiddenLightChild(n, openShadow) {
    if (!openShadow || !n || !('assignedSlot' in n)) return false;
    const slot = n.assignedSlot;
    if (!slot) return true;
    for (let c = slot, d = 0; c && d < 20; c = c.parentElement, d++) {
      try {
        const cs = getComputedStyle(c);
        if (cs.display === 'none' || cs.visibility === 'hidden') return true;
        if (cs.display !== 'contents' && cs.overflow !== 'visible' && cs.overflowY !== 'visible') {
          const r = c.getBoundingClientRect();
          if (r.height < 1 || r.width < 1) return true;
        }
      } catch (e) {}
    }
    return false;
  }

  function collectText(node, out, depth, slots, lightOnly) {
    let prev = null;
    let mute = null;
    const openShadow = !!(lightOnly && node && node.nodeType === 1 && node.shadowRoot);
    const kids = childList(node, slots, lightOnly);
    for (let i = 0; i < kids.length; i++) {
      const n = kids[i];
      if (isHiddenLightChild(n, openShadow)) continue;
      if (n.nodeType === 3) {
        if (!n.nodeValue) continue;
        if (mute === null && n.nodeValue.trim()) mute = zeroFont(node);
        if (!mute) { out.push(textValue(n)); prev = n; }
        continue;
      }
      if (n.nodeType !== 1) continue;
      if (tagOf(n) === 'BR') { out.push('\n'); prev = n; continue; }
      if (isHardSkip(n)) {
        if (keepVerbatim(n)) { pushGap(out, prev, n); out.push(VERBATIM + n.textContent + VERBATIM); prev = n; }
        continue;
      }
      if (depth < 80 && !isVisible(n)) continue;
      pushGap(out, prev, n);
      collectText(n, out, depth + 1, slots || !!shadowOf(n), false);
      prev = n;
    }
    return out;
  }

  /* 单元元素自身若是宿主，其影子树由 walkShadow 单独抽取，这里只读普通子节点 */
  function inlineTextOf(node) {
    return collectText(node, [], 0, false, true).join('');
  }

  function inlineTextOfNodes(nodes) {
    const out = [];
    let prev = null;
    const mute = nodes.length > 0 && zeroFont(nodes[0].parentNode);
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (n.nodeType === 3) { if (n.nodeValue && !mute) out.push(textValue(n)); }
      else if (tagOf(n) === 'BR') out.push('\n');
      else if (!isHardSkip(n)) { pushGap(out, prev, n); collectText(n, out, 0, !!shadowOf(n), false); }
      else if (keepVerbatim(n)) { pushGap(out, prev, n); out.push(VERBATIM + n.textContent + VERBATIM); }
      prev = n;
    }
    return out.join('');
  }

  /*
   * 控件组：<p><button>Accept all</button> <button>Manage</button></p>、顶栏链接条、标签胶囊条等
   * 只由短按钮 / 短链接组成的块。整块合成一句会把几个标签拼成一段怪文，还会让仅译文模式丢掉按钮外观；
   * 因此每个控件单独成单元，译文随后放进控件自身。
   */
  const CONTROL_TAGS = new Set(['BUTTON', 'A', 'LABEL']);
  const CONTROL_GROUP_MAX_LEN = 28;
  function controlGroup(el) {
    const direct = controlGroupOf(el.childNodes, 2);
    if (direct) return direct;
    // 外层仅包了一个行内容器（如 HN 的 <td><span class="pagetop"><a>...</a> | <a>...</a></span></td>）
    let sole = null;
    for (let n = el.firstChild; n; n = n.nextSibling) {
      if (n.nodeType === 3) { if (/[\p{L}\p{N}]/u.test(n.nodeValue || '')) return null; continue; }
      if (n.nodeType !== 1 || isHardSkip(n) || !isVisible(n)) continue;
      if (sole) return null;
      sole = n;
    }
    return sole && sole.childElementCount >= 2 ? controlGroupOf(sole.childNodes, 2) : null;
  }

  /* 剥离纯内联单子包装（如 <b><a href>Hacker News</a></b> 或 <span><a class="pill">Billing</a></span>） */
  function unwrapControl(el) {
    let cur = el;
    for (let depth = 0; depth < 3; depth++) {
      if (CONTROL_TAGS.has(tagOf(cur))) return cur;
      let sole = null;
      for (let n = cur.firstChild; n; n = n.nextSibling) {
        if (n.nodeType === 3) { if (/[\p{L}\p{N}()[\]]/u.test(n.nodeValue || '')) return cur; continue; }
        if (n.nodeType !== 1 || isHardSkip(n) || !isVisible(n)) continue;
        if (sole) return cur;
        sole = n;
      }
      if (!sole) return cur;
      cur = sole;
    }
    return cur;
  }

  function controlGroupOf(list, min) {
    // 单一内联包装里装着一排胶囊 / 链接（如 Notion 帮助中心的 <div style="display:inline"><a>Billing</a><a>...</a></div>）
    if (list.length === 1 && list[0].nodeType === 1 && list[0].childElementCount >= 2 && !CONTROL_TAGS.has(tagOf(list[0]))) {
      const inner = controlGroupOf(list[0].childNodes, 2);
      if (inner) return inner;
    }
    const kids = [];
    for (let i = 0; i < list.length; i++) {
      const n = list[i];
      if (n.nodeType === 3) {
        const v = n.nodeValue || '';
        // 含字母数字，或括号/引号连接（如 "commit message (<a>#123</a>)"）：属于同一句子，不能拆成独立控件
        if (/[\p{L}\p{N}()[\]]/u.test(v)) return null;
        continue;
      }
      if (n.nodeType !== 1 || isHardSkip(n) || !isVisible(n)) continue;
      if (tagOf(n) === 'BR') continue;
      const target = unwrapControl(n);
      let ok = CONTROL_TAGS.has(tagOf(target));
      if (!ok) {
        const d = getComputedStyle(target).display;
        ok = d === 'inline-block' || d === 'inline-flex';
      }
      const txt = (target.textContent || '').trim();
      if (!ok || U.visualLength(txt) > CONTROL_GROUP_MAX_LEN || /[(\[]$/.test(txt)) return null;
      kids.push(target);
    }
    return kids.length >= min ? kids : null;
  }

  const HTML_LIKE_RE = /<\/?[a-z][a-z0-9-]*[\s>\/]/i;
  const HTML_TAG_RE = /<\/?[a-z][a-z0-9-]*(?:\s[^<>]*)?\/?>/gi;

  function tagCount(s) {
    return (s.match(HTML_TAG_RE) || []).length;
  }
  function codeTagCount(el) {
    let n = 0;
    const list = el && el.querySelectorAll ? el.querySelectorAll('code,kbd,samp,tt,var') : [];
    for (let i = 0; i < list.length && i < 50; i++) n += tagCount(list[i].textContent || '');
    return n;
  }

  function pushUnit(ctx, el, text, kind, anchorNode, nodes) {
    if (ctx.units.length >= MAX_UNITS) return;
    let norm = U.normalizeText(text);
    if (norm.indexOf(VERBATIM) >= 0) {
      // 只有「不翻译」片段（整块就是一个品牌名 / 一段代码）不值得送翻
      if (!U.isTranslatable(U.normalizeText(norm.replace(VERBATIM_RE, ' ')), ctx.settings, true)) return;
      norm = U.normalizeText(norm.replace(/\u2063/g, ''));
    }
    if (!U.isTranslatable(norm, ctx.settings, true)) return;
    // 兜底：看起来是序列化的 HTML（虚拟列表占位、隐藏的无障碍副本）绝不送去翻译
    // 写在 <code> 里的标签是文档在讲解 HTML（MDN、React 文档），不算
    if (HTML_LIKE_RE.test(norm) && tagCount(norm) - codeTagCount(el) >= 3) return;
    ctx.seq++;
    ctx.units.push({
      id: ctx.seq,
      seq: ctx.seq,
      el: el,
      text: norm,
      kind: kind,                       // 'full' | 'partial'
      anchorNode: anchorNode || null,
      nodes: nodes || null,             // 'partial' 单元的行内节点（仅译文模式隐藏原文时用）
      unit: true
    });
  }

  /*
   * 影子树（Web Components：MSN、Salesforce、Reddit 的 shreddit-*，以及挂载 closed 影子根的常规容器 div/section 等）：
   * open 直接可读；closed 经扩展专用的 chrome.dom API 读取（只对自定义元素或规范允许挂载影子根的 HTML 容器元素调用）。
   */
  const DOM_API = globalThis.chrome && chrome.dom && typeof chrome.dom.openOrClosedShadowRoot === 'function'
    ? chrome.dom.openOrClosedShadowRoot : null;
  function shadowOf(el) {
    if (!el || el.nodeType !== 1) return null;
    if (el.shadowRoot) return el.shadowRoot;
    if (!DOM_API) return null;
    const tag = tagOf(el);
    if (tag.indexOf('-') > 0 || (SHADOW_HOST_TAGS.has(tag) && (!el.firstChild || el.childElementCount > 0))) {
      try { return DOM_API(el) || null; } catch (e) { /* 非 HTMLElement 等忽略 */ }
    }
    return null;
  }

  /*
   * 行内元素实际包裹块级内容时的容器识别：
   *  1) 自定义元素 / Shadow DOM 宿主默认 display:inline，组件作者常不写 :host{display:block}；
   *  2) 标准 HTML5 中 <a>（以及部分设为 display:inline 的包装元素）可直接包裹整张卡片（<div>/<h2>/<p>，如 BBC 新闻卡），
   *     若不向内展开会把整张卡片的标题、摘要、时间拼成一段挤在卡片底部。
   */
  function hostOfBlocks(el, depth, cache, strictOnly) {
    if ((depth || 0) > 6) return false;
    if (cache && cache.has(el)) return cache.get(el);
    let hit = false;
    const sr = shadowOf(el);
    if (sr && treeHasBlocks(sr, (depth || 0) + 1, cache, false)) hit = true;
    else if (el.childElementCount > 0) {
      const isCustom = tagOf(el).indexOf('-') > 0;
      hit = treeHasBlocks(el, (depth || 0) + 1, cache, isCustom ? false : (strictOnly !== false));
    }
    if (cache) cache.set(el, hit);
    return hit;
  }

  function treeHasBlocks(root, depth, cache, strictOnly) {
    if (depth > 6) return false;
    let i = 0;
    for (let c = root.firstElementChild; c && i < 30; c = c.nextElementSibling, i++) {
      if (HARD_SKIP_TAGS.has(tagOf(c))) continue;
      let cs = null;
      try { cs = getComputedStyle(c); } catch (e) { continue; }
      if (cs.display === 'contents') {
        if (treeHasBlocks(c, depth + 1, cache, strictOnly)) return true;
        continue;
      }
      if (strictOnly ? isStrictBlock(c, cs) : isBlockish(c, cs)) return true;
      if (hostOfBlocks(c, depth, cache, strictOnly)) return true;
    }
    return false;
  }

  function noteHidden(ctx, el) {
    if (ctx.hiddenEls && ctx.hiddenEls.length < MAX_HIDDEN_TRACK) ctx.hiddenEls.push(el);
  }

  /* 影子根本身不是元素（没有样式、不能作为插入锚点），逐个子元素当作独立块遍历 */
  function walkShadow(root, ctx, depth) {
    ctx.shadowRoots.push(root);
    for (let n = root.firstElementChild; n; n = n.nextElementSibling) {
      if (isHardSkip(n)) continue;
      if (!isVisible(n)) { noteHidden(ctx, n); continue; }
      walk(n, ctx, depth + 1, getComputedStyle(n));
    }
  }

  function walk(el, ctx, depth, selfStyle) {
    if (depth > MAX_DEPTH || ctx.units.length >= MAX_UNITS) return;
    if (isHardSkip(el)) return;
    const tag = tagOf(el);
    // 行内代码用元素一旦被 CSS 变成块级容器（例如 div > code{display:block}），
    // 整块都是代码，必须跳过；而行内的 <code> 仍会作为句子的一部分参与翻译。
    if (INLINE_SOFT_SKIP.has(tag)) return;
    // 已有投影节点的 <slot>：其内部 fallback 子元素不显示，投影内容已随宿主的普通子节点抽取
    if (tag === 'SLOT' && el.assignedNodes && el.assignedNodes({ flatten: true }).length) return;
    const sr = shadowOf(el);
    if (sr) walkShadow(sr, ctx, depth);      // 宿主的普通子节点（经 slot 投影显示）照常在下面处理

    const inlineNodes = [];
    const blockKids = [];
    const blockStyles = [];
    const openShadow = !!el.shadowRoot;
    for (let n = el.firstChild; n; n = n.nextSibling) {
      if (isHiddenLightChild(n, openShadow)) continue;
      if (n.nodeType === 3) { if (n.nodeValue && n.nodeValue.trim()) inlineNodes.push(n); continue; }
      if (n.nodeType !== 1) continue;
      if (isHardSkip(n)) continue;
      if (!isVisible(n)) { noteHidden(ctx, n); continue; }
      const cs = getComputedStyle(n);
      if (isBlockish(n, cs) || hostOfBlocks(n, 0, ctx.blockCache)) { blockKids.push(n); blockStyles.push(cs); }
      else inlineNodes.push(n);
    }

    if (!blockKids.length) {
      // 叶子块：整段文本就是一个翻译单元
      const text = inlineTextOf(el);
      const group = controlGroup(el);
      if (group) {
        for (let i = 0; i < group.length; i++) pushUnit(ctx, group[i], inlineTextOf(group[i]), 'full', null);
        return;
      }
      pushUnit(ctx, el, text, 'full', null);
      return;
    }

    // 混合元素：行内部分单独成单元，插入在最后一个行内节点之后
    if (inlineNodes.length) {
      const text = inlineTextOfNodes(inlineNodes);
      // 段落之后跟着一排按钮 / 链接（如「创建账号」「登录」）：逐个控件处理，不拼成一句
      const group = controlGroupOf(inlineNodes, 1);
      if (group) {
        for (let i = 0; i < group.length; i++) pushUnit(ctx, group[i], inlineTextOf(group[i]), 'full', null);
      } else {
        pushUnit(ctx, el, text, 'partial', inlineNodes[inlineNodes.length - 1], inlineNodes);
      }
    }
    for (let i = 0; i < blockKids.length; i++) walk(blockKids[i], ctx, depth + 1, blockStyles[i]);
  }

  function collect(root, settings) {
    /** @type {WptUnitList} */
    const units = [];
    const ctx = {
      units: units,
      settings: settings || NS.DEFAULT_SETTINGS,
      seq: 0,
      shadowRoots: [],
      hiddenEls: [],
      blockCache: new WeakMap()
    };
    const start = root || document.body;
    if (!start) return [];
    let rootStyle = null;
    try { rootStyle = getComputedStyle(start); } catch (e) {}
    walk(start, ctx, 0, rootStyle);
    // 途经的影子根：MutationObserver 看不到影子树内部的变化，内容脚本需要逐个追加观察
    ctx.units.shadowRoots = ctx.shadowRoots;
    // 因暂时不可见而跳过的元素：标签页切换 / 折叠展开 / 滚动淡入变为可见时可立即增量翻译
    ctx.units.hiddenEls = ctx.hiddenEls;
    return ctx.units;
  }

  /* 视口优先：先把用户看得见的内容翻出来 */
  function byViewportPriority(units, win) {
    const w = win || window;
    const vh = w.innerHeight || 800;
    const scrollY = w.scrollY || 0;
    const top = scrollY - vh * 0.35;
    const bottom = scrollY + vh * 1.4;
    for (let i = 0; i < units.length; i++) {
      const u = units[i];
      let y = Number.MAX_SAFE_INTEGER;
      if (u.isTitle) y = -1;
      else if (u.el && u.el.isConnected) {
        try { y = u.el.getBoundingClientRect().top + scrollY; } catch (e) { y = Number.MAX_SAFE_INTEGER; }
      }
      u.absTop = y;
      u.inView = y >= top && y <= bottom;
    }
    const idx = units.map(function (u, i) { return i; });
    idx.sort(function (a, b) {
      const ua = units[a], ub = units[b];
      if (ua.inView !== ub.inView) return ua.inView ? -1 : 1;
      if (ua.inView && ub.inView) return ua.absTop - ub.absTop;
      return a - b;                       // 其余保持文档顺序
    });
    return idx.map(function (i) { return units[i]; });
  }

  /* 节点及其祖先是否真的显示在页面上（增量扫描的起点可能位于隐藏的占位容器内部） */
  function isRendered(node) {
    const el = node && (node.nodeType === 1 ? node : node.parentElement);
    if (!el) return false;
    // display:contents 的节点自身没有盒子，checkVisibility 恒为假；交给下面逐级的 isVisible 判定
    if (typeof el.checkVisibility === 'function' && getComputedStyle(el).display !== 'contents') {
      try { if (!el.checkVisibility({ visibilityProperty: true })) return false; } catch (e) { /* 忽略 */ }
    }
    for (let c = el, d = 0; c && c !== document.body && d < 200; c = c.parentElement, d++) {
      if (!isVisible(c)) return false;
    }
    return true;
  }

  NS.Extractor = {
    isRendered: isRendered,
    collect: collect,
    byViewportPriority: byViewportPriority,
    isHardSkip: isHardSkip,
    isVisible: isVisible,
    isBlockish: isBlockish,
    isAppShell: isAppShell,
    shadowOf: shadowOf
  };
})();
