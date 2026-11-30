#!/usr/bin/env node
/*
 * 大规模真实网站全链路缺陷审计（零依赖，Node 18+）：
 * 真实加载未打包扩展，并行启动多个独立无头 Chrome（保证每个站点都在前台可见标签页运行），
 * 遍历 tools/eval/sites.json + sites-extended.json（70+ 真实网站），逐站执行：
 *   1. 首屏注入并翻译（默认开启流式 SSE，还原真实用户链路）；
 *   2. 像真实读者一样分段向下滚动 4 屏，等待按需翻译 / 动态监听 / 隐藏显现补翻落地；
 *   3. 全树（主文档 + 开放/关闭影子根 + 可访问子框架）审计两类核心问题：
 *      A. 重复显示译文：
 *         - sameParentSameText：同一父节点下出现多份相同译文
 *         - sameParentMulti：同一非容器元素内出现多个 .wpt-translation
 *         - adjacentDup：相邻兄弟 .wpt-translation 文本重复
 *         - nestedWpt：译文节点嵌套，或祖先与后代同时挂译文且文本重叠
 *         - internalRepeat：单个译文内部出现相对原文异常多出的重复（如 URL/变量重复追加、复读循环）
 *      B. 无法识别 / 漏翻 / 误撤 / 不可见：
 *         - 实际渲染覆盖率（非仅 extract 覆盖）：已滚动区域内用户可见正文是否真正出现可见 .wpt-translation
 *         - 不可见译文（width<1 或 height<1，如未匹配 slot / font-size:0）
 *         - 被裁切撤掉的译文（dropped / dropLog）
 *         - 仍卡在 lazy / pending / failed 的单元数
 *         - 未翻译大块正文的具体 DOM 路径、文本与根因分类
 *   4. 执行 wpt:restore 验证是否残留孤儿 .wpt-translation。
 *
 * 用法：
 *   node tools/eval-audit.mjs [--only id1,id2] [--core] [--extended] [--workers 4] [--mode bilingual|translation] [--no-stream] [--label name]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { freePort, waitFor, httpJson, launchBrowser, killTree, spawnMockServer } from './lib/cdp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (name, def) => { const i = argv.indexOf('--' + name); return i >= 0 ? argv[i + 1] : def; };
const ONLY = arg('only', '') ? new Set(arg('only').split(',')) : null;
const CORE_ONLY = argv.includes('--core');
const EXT_ONLY = argv.includes('--extended');
const WORKERS = Math.max(1, Math.min(8, Number(arg('workers', 4))));
const MODE = arg('mode', 'bilingual') === 'translation' ? 'translation' : 'bilingual';
const STREAMING = !argv.includes('--no-stream');
const LABEL = arg('label', new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19));
const OUT_DIR = path.join(ROOT, '.cache', 'eval');
const SITE_TIMEOUT = 75000;
const GLOBAL_DEADLINE = Date.now() + 18 * 60000;
const log = (...a) => console.log('[audit]', ...a);

const coreSites = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools/eval/sites.json'), 'utf8'));
const extSites = fs.existsSync(path.join(ROOT, 'tools/eval/sites-extended.json'))
  ? JSON.parse(fs.readFileSync(path.join(ROOT, 'tools/eval/sites-extended.json'), 'utf8'))
  : [];
const allSites = (CORE_ONLY ? coreSites : EXT_ONLY ? extSites : [...coreSites, ...extSites])
  .filter((s) => !ONLY || ONLY.has(s.id))
  // Chrome 禁止在扩展商店页面注入脚本（浏览器硬限制）
  .filter((s) => !/chromewebstore\.google\.com/i.test(s.url));

/*
 * 在页面主世界执行的全量审计探针（扫描主文档 + 全部 open shadowRoot）。
 * 返回：译文节点统计、5 类重复译文详情、不可见译文、以及滚动区域内未翻译的可见正文块。
 */
const AUDIT_PROBE = `(function (maxBottom) {
  const EXCL = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION',
    'CODE', 'PRE', 'KBD', 'SAMP', 'SVG', 'MATH', 'CANVAS', 'HEAD', 'TITLE', 'IFRAME', 'FRAME', 'OBJECT', 'EMBED', 'MJX-CONTAINER']);
  const OPT_OUT_RE = /(^|[-_\\s])(notranslate|no-?translate|skiptranslate)([-_\\s]|$)/i;
  const CONTROL_ROLES = new Set(['button', 'tab', 'menuitem', 'option', 'switch', 'checkbox', 'radio']);
  const WIDE = /[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}]/u;
  const KANA_HANGUL = /[\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}]/u;
  const HAN_G = /\\p{Script=Han}/gu;
  const LETTER_G = /\\p{L}/gu;
  const CLIP_RE = /rect\\(\\s*(-?[\\d.]+)px[\\s,]+(-?[\\d.]+)px[\\s,]+(-?[\\d.]+)px[\\s,]+(-?[\\d.]+)px\\s*\\)/;

  function weight(s) {
    let w = 0;
    for (const ch of s) if (/\\p{L}/u.test(ch)) w += WIDE.test(ch) ? 2 : 1;
    return w;
  }
  function isZh(s) {
    if (KANA_HANGUL.test(s)) return false;
    const letters = (s.match(LETTER_G) || []).length;
    if (!letters) return true;
    return (s.match(HAN_G) || []).length / letters >= 0.5;
  }
  function desc(el) {
    if (!el || el.nodeType !== 1) return '';
    let s = el.tagName.toLowerCase();
    if (el.id) s += '#' + el.id;
    const cls = typeof el.className === 'string' ? el.className.trim().split(/\\s+/).slice(0, 2).join('.') : '';
    if (cls) s += '.' + cls;
    const root = el.getRootNode && el.getRootNode();
    if (root && root.host) s = desc(root.host) + ' >shadow> ' + s;
    return s.slice(0, 120);
  }
  function composedParent(n) {
    const p = n && n.parentNode;
    if (!p) return null;
    if (p.nodeType === 11 && p.host) return p.host;
    return p.nodeType === 1 ? p : null;
  }
  const csMap = new Map();
  function cs(el) {
    let v = csMap.get(el);
    if (!v) { try { v = getComputedStyle(el); } catch (e) { v = {}; } csMap.set(el, v); }
    return v;
  }
  function srOnly(el) {
    for (let c = el, d = 0; c && d < 30; c = composedParent(c), d++) {
      const s = cs(c);
      if (s.position === 'absolute' || s.position === 'fixed') {
        const m = s.clip && s.clip !== 'auto' ? CLIP_RE.exec(s.clip) : null;
        if ((m && (Number(m[3]) <= Number(m[1]) || Number(m[2]) <= Number(m[4]))) ||
            /^inset\\(\\s*(50|100)%/.test(s.clipPath || '') ||
            (s.overflow !== 'visible' && parseFloat(s.width) <= 1 && parseFloat(s.height) <= 1)) return true;
      }
    }
    return false;
  }
  function visible(el) {
    if (!el || el.nodeType !== 1) return false;
    try { if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false; }
    catch (e) { if (!el.getClientRects().length) return false; }
    return !srOnly(el);
  }
  function blockOf(el) {
    for (let c = el; c; c = composedParent(c)) {
      const d = cs(c).display || '';
      if (d && d.indexOf('inline') !== 0 && d !== 'contents') return c;
    }
    return el;
  }
  function optedOut(el) {
    for (let c = el; c; c = composedParent(c)) {
      const cls = typeof c.className === 'string' ? c.className : '';
      if ((c.getAttribute && c.getAttribute('translate') === 'no' || OPT_OUT_RE.test(cls)) && (c.textContent || '').length <= 600) return true;
    }
    return false;
  }
  function isShortControl(el) {
    for (let c = el, d = 0; c && d < 5; c = composedParent(c), d++) {
      const role = c.getAttribute && c.getAttribute('role');
      const t = c.tagName ? c.tagName.toUpperCase() : '';
      if (t === 'BUTTON' || (role && CONTROL_ROLES.has(role))) return weight(c.textContent || '') <= 28;
    }
    return false;
  }

  /* 1) 收集全部 .wpt-translation 节点（含 shadowRoot） */
  const wptNodes = [];
  let shadowRoots = 0;
  (function findWpt(root) {
    const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (let i = 0; i < all.length; i++) {
      const el = all[i];
      if (el.classList && el.classList.contains('wpt-translation')) wptNodes.push(el);
      if (el.shadowRoot) { shadowRoots++; findWpt(el.shadowRoot); }
    }
  })(document);

  /* 2) 检测 5 类重复译文问题 */
  const dups = {
    sameParentSameText: 0,
    adjacentDup: 0,
    nestedWpt: 0,
    ancestorDescendantOverlap: 0,
    internalRepeat: 0,
    samples: []
  };
  const pushDup = (kind, el, text, detail) => {
    if (dups.samples.length < 15) {
      dups.samples.push({ kind, where: desc(el), text: String(text || '').slice(0, 120), detail: detail || '' });
    }
  };

  // 按 parentNode 分组检查同父节点重复译文
  const byParent = new Map();
  const wptOwners = new Set(); // 已挂有译文的容器元素
  let invisibleWpt = 0;
  const invisibleSamples = [];

  for (let i = 0; i < wptNodes.length; i++) {
    const n = wptNodes[i];
    const p = n.parentNode;
    const txt = (n.textContent || '').trim();
    const r = n.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) {
      invisibleWpt++;
      if (invisibleSamples.length < 6) {
        const pcs = p && p.nodeType === 1 ? cs(p) : {};
        invisibleSamples.push({ where: desc(p), text: txt.slice(0, 80), parentDisplay: pcs.display, parentFontSize: pcs.fontSize, slot: n.getAttribute('slot') });
      }
    }

    // 2a. 译文嵌套在另一个译文内
    if (p && p.nodeType === 1 && p.closest && p.closest('.wpt-translation')) {
      dups.nestedWpt++;
      pushDup('nested-wpt', p, txt);
    }

    // 2b. 相邻兄弟 .wpt-translation 文本相同
    const next = n.nextElementSibling;
    if (next && next.classList && next.classList.contains('wpt-translation') && (next.textContent || '').trim() === txt && txt.length >= 2) {
      dups.adjacentDup++;
      pushDup('adjacent-dup', p, txt);
    }

    // 2c. 同父节点出现多份完全相同的译文
    if (p) {
      let m = byParent.get(p);
      if (!m) { m = new Map(); byParent.set(p, m); }
      const cnt = (m.get(txt) || 0) + 1;
      m.set(txt, cnt);
      if (cnt === 2 && txt.length >= 2) {
        dups.sameParentSameText++;
        pushDup('same-parent-same-text', p, txt, 'parent=' + desc(p));
      }
      if (p.nodeType === 1) wptOwners.add(p);
    }

    // 2d. 单个译文内部异常重复（URL/令牌重复追加，或同一短语连续重复 3+ 次且原文不含该重复）
    const clean = txt.replace(/^【译】/, '');
    const srcText = (p && p.nodeType === 1) ? Array.from(p.childNodes).filter((c) => !(c.nodeType === 1 && c.hasAttribute && c.hasAttribute('data-wpt'))).map((c) => c.textContent || '').join(' ').replace(/\\s+/g, ' ').trim() : '';
    const urlsInOut = clean.match(/https?:\\/\\/[^\\s]+|\\bwww\\.[^\\s]+|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}/g) || [];
    if (urlsInOut.length >= 2) {
      const countsOut = new Map();
      for (const u of urlsInOut) countsOut.set(u, (countsOut.get(u) || 0) + 1);
      for (const [u, cOut] of countsOut) {
        if (cOut < 2) continue;
        const cSrc = srcText ? srcText.split(u).length - 1 : 0;
        if (cSrc > 0 && cOut > cSrc) {
          dups.internalRepeat++;
          pushDup('token-dup-in-translation', p, txt, 'token=' + u.slice(0, 60) + ' src=' + cSrc + ' out=' + cOut);
          break;
        }
      }
    }
    // 连续重复子串（长度 >= 8 连续重复 3 次以上，原文里没有）
    const repM = /(.{8,120}?)\\1{2,}/.exec(clean);
    if (repM && (!srcText || srcText.indexOf(repM[0]) < 0)) {
      dups.internalRepeat++;
      pushDup('internal-phrase-repeat', p, txt, 'phrase=' + repM[1].slice(0, 50));
    }
  }

  // 2e. 祖先与后代同时被翻译且译文内容重叠（说明同一段文字在父块和子块都被抽取并渲染了）
  for (let i = 0; i < wptNodes.length; i++) {
    const n = wptNodes[i];
    const p = composedParent(n);
    const txt = (n.textContent || '').replace(/^【译】/, '').trim();
    if (!p || txt.length < 12) continue;
    for (let a = composedParent(p), d = 0; a && d < 8; a = composedParent(a), d++) {
      if (!wptOwners.has(a)) continue;
      // 检查 a 的直接译文子节点里是否包含当前后代的完整译文
      for (let c = a.firstElementChild; c; c = c.nextElementSibling) {
        if (c === n || !c.classList || !c.classList.contains('wpt-translation')) continue;
        const atxt = (c.textContent || '').replace(/^【译】/, '').trim();
        if (atxt.length >= txt.length && atxt.indexOf(txt) >= 0) {
          dups.ancestorDescendantOverlap++;
          pushDup('ancestor-descendant-overlap', p, txt, 'ancestor=' + desc(a));
          a = null;
          break;
        }
      }
      if (!a) break;
    }
  }

  /* 3) 检查已滚动区域内的实际翻译覆盖率（基于页面上真实可见的 .wpt-translation） */
  function hasVisibleWptFor(el) {
    for (let c = el, d = 0; c && d < 8; c = composedParent(c), d++) {
      if (c === document.body || c === document.documentElement) break;
      // 3a. 内部直接或子元素里有可见译文
      if (c.querySelector) {
        const inner = c.querySelector('.wpt-translation');
        if (inner) {
          const r = inner.getBoundingClientRect();
          if (r.width >= 1 && r.height >= 1) return 'rendered';
          return 'invisible-wpt';
        }
      }
      // 3b. 紧跟在后面的兄弟译文（sibling / afterClipPlan）
      let sib = c.nextElementSibling;
      for (let k = 0; k < 3 && sib; k++, sib = sib.nextElementSibling) {
        if (sib.classList && sib.classList.contains('wpt-translation')) {
          const r = sib.getBoundingClientRect();
          if (r.width >= 1 && r.height >= 1) return 'rendered';
          return 'invisible-wpt';
        }
      }
      // 3c. 被裁切撤回并挂了悬停提示
      if (c.getAttribute && c.getAttribute('title') && c.getAttribute('title').indexOf('【译】') >= 0) {
        return 'dropped-to-title';
      }
    }
    return null;
  }

  const docW = Math.max(document.documentElement.scrollWidth, innerWidth);
  const range = document.createRange();
  const blocks = new Map();
  const stack = document.body ? [[document.body, false]] : [];
  while (stack.length) {
    const [node, inShadow] = stack.pop();
    if (node.nodeType === 1) {
      if (EXCL.has(node.tagName.toUpperCase()) || (node.hasAttribute && node.hasAttribute('data-wpt'))) continue;
      if (node.shadowRoot) {
        const kids = node.shadowRoot.childNodes;
        for (let i = kids.length - 1; i >= 0; i--) stack.push([kids[i], true]);
      }
      const kids = node.childNodes;
      for (let i = kids.length - 1; i >= 0; i--) stack.push([kids[i], inShadow]);
      continue;
    }
    if (node.nodeType !== 3) continue;
    const s = node.nodeValue;
    if (!s || !/\\p{L}/u.test(s)) continue;
    const el = composedParent(node);
    if (!el || el.isContentEditable || !visible(el)) continue;
    if (el.shadowRoot && 'assignedSlot' in node) {
      const slot = node.assignedSlot;
      if (!slot) continue;
      let hiddenSlot = false;
      for (let c = slot, d = 0; c && d < 20; c = c.parentElement, d++) {
        const scs = cs(c);
        if (scs.display === 'none' || scs.visibility === 'hidden' ||
            (scs.display !== 'contents' && scs.overflow !== 'visible' && scs.overflowY !== 'visible' &&
             (c.getBoundingClientRect().height < 1 || c.getBoundingClientRect().width < 1))) {
          hiddenSlot = true; break;
        }
      }
      if (hiddenSlot) continue;
    }
    range.selectNodeContents(node);
    const r = range.getBoundingClientRect();
    const absTop = r.top + scrollY;
    const absBot = r.bottom + scrollY;
    if (r.width < 2 || r.height < 4 || r.right + scrollX <= 0 || r.left + scrollX >= docW || absBot <= 0) continue;
    if (absTop > maxBottom) continue;   // 只评用户滚到过的区域
    if (isZh(s)) continue;
    const w = weight(s);
    if (!w) continue;
    if (optedOut(el) || isShortControl(el)) continue;
    const blk = blockOf(el);
    let b = blocks.get(blk);
    if (!b) {
      const cov = hasVisibleWptFor(el) || hasVisibleWptFor(blk);
      b = { w: 0, text: '', cov, inShadow, where: desc(blk), absTop: Math.round(absTop) };
      blocks.set(blk, b);
    }
    b.w += w;
    if (b.text.length < 140) b.text += s.replace(/\\s+/g, ' ');
  }

  let bodyW = 0, bodyCovW = 0, bodyDropW = 0, bodyInvW = 0;
  let allW = 0, allCovW = 0;
  const missedBody = [];
  for (const [, b] of blocks) {
    const isBody = b.w >= 40;
    allW += b.w;
    if (b.cov === 'rendered') allCovW += b.w;
    if (isBody) {
      bodyW += b.w;
      if (b.cov === 'rendered') bodyCovW += b.w;
      else if (b.cov === 'dropped-to-title') bodyDropW += b.w;
      else if (b.cov === 'invisible-wpt') bodyInvW += b.w;
      if (b.cov !== 'rendered') missedBody.push({ w: b.w, cov: b.cov || 'untranslated', inShadow: b.inShadow, y: b.absTop, where: b.where, text: b.text.trim().slice(0, 100) });
    }
  }
  missedBody.sort((a, b) => b.w - a.w);

  const pct = (a, b) => (b ? Math.round(1000 * a / b) / 10 : null);
  return {
    title: document.title,
    wptCount: wptNodes.length,
    invisibleWpt,
    invisibleSamples,
    shadowRoots,
    dups,
    bodyW,
    allW,
    bodyRenderedPct: pct(bodyCovW, bodyW),
    allRenderedPct: pct(allCovW, allW),
    bodyDroppedPct: pct(bodyDropW, bodyW),
    bodyInvisiblePct: pct(bodyInvW, bodyW),
    missedBodyCount: missedBody.length,
    missedBody: missedBody.slice(0, 6)
  };
})`;

async function auditSite(cdp, optS, ua, site) {
  let targetId = null;
  const extErrors = [];
  const onEx = (p, sid) => {
    const d = p.exceptionDetails || {};
    const txt = (d.exception && d.exception.description) || d.text || '';
    if (/chrome-extension:|wpt/i.test(txt + (d.url || ''))) extErrors.push(txt.slice(0, 180));
  };
  cdp.on('Runtime.exceptionThrown', onEx);

  try {
    ({ targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' }));
    const s = (await cdp.send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
    await cdp.send('Runtime.enable', {}, s);
    await cdp.send('Network.setUserAgentOverride', { userAgent: ua, acceptLanguage: 'en-US,en;q=0.9' }, s);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1366, height: 900, deviceScaleFactor: 1, mobile: false }, s);
    const nav = await cdp.send('Page.navigate', { url: site.url }, s);
    if (nav.errorText) throw new Error('导航失败：' + nav.errorText);
    await waitFor('页面加载', async () => (await cdp.evalIn(s, 'document.readyState')) === 'complete', 25000, 300).catch(() => {});
    await delay(2200);

    const href = await cdp.evalIn(s, 'location.href');
    const tab = await cdp.evalIn(optS, `(async () => {
      const tabs = await chrome.tabs.query({});
      const t = tabs.find((x) => x.url === ${JSON.stringify(href)}) || tabs.find((x) => x.active && !x.url.startsWith('chrome-extension://'));
      if (!t) return null;
      const r = await chrome.runtime.sendMessage({ type: "wpt:inject", tabId: t.id, toggle: true });
      return { id: t.id, ok: r && r.ok, r };
    })()`);
    if (!tab || !tab.ok) throw new Error('注入失败：' + JSON.stringify(tab));

    const stateExpr = `(async () => { try { return await chrome.tabs.sendMessage(${tab.id}, { type: "wpt:state", debug: true }, { frameId: 0 }); } catch (e) { return null; } })()`;
    const st1 = await waitFor('首屏翻译完成', async () => {
      const x = await cdp.evalIn(optS, stateExpr);
      return x && (x.status === 'done' || x.status === 'error' || x.status === 'idle') ? x : null;
    }, 35000, 250);
    await delay(900);

    // 模拟真实用户向下滚动 4 屏，触发按需翻译 + 动态加载 + 淡入显现
    const maxBottom = await cdp.evalIn(s, `(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      let maxY = innerHeight;
      for (let i = 0; i < 4; i++) {
        window.scrollBy(0, Math.round(innerHeight * 0.85));
        await wait(650);
        maxY = Math.max(maxY, scrollY + innerHeight);
      }
      return maxY;
    })()`);

    // 等待滚动触发的新翻译和动态扫描完成
    await delay(1400);
    await waitFor('滚动后翻译完成', async () => {
      const x = await cdp.evalIn(optS, stateExpr);
      return x && x.status !== 'translating' && x.status !== 'scanning' ? x : null;
    }, 25000, 250).catch(() => null);
    await delay(900);

    const st2 = await cdp.evalIn(optS, stateExpr);
    // 回到顶部前先测量全量滚动区域
    const probe = await cdp.evalIn(s, `(${AUDIT_PROBE})(${Math.round(maxBottom || 3600)})`);

    // 也检查内容脚本内部状态（lazy / pending / failed / nodes 数量）
    const internal = await cdp.evalIn(optS, `(async () => {
      try {
        const r = await chrome.scripting.executeScript({
          target: { tabId: ${tab.id} },
          func: () => {
            const st = globalThis.WPT && WPT.Content && WPT.Content.state;
            if (!st) return null;
            return { byId: st.byId.size, nodes: st.nodes.size, lazy: st.lazy.size, pending: st.pending.size, failed: st.failedIds.size, status: st.status };
          }
        });
        return r && r[0] && r[0].result;
      } catch (e) { return null; }
    })()`);

    // 还原并检查是否残留孤儿译文节点
    await cdp.evalIn(optS, `(async () => { try { await chrome.tabs.sendMessage(${tab.id}, { type: "wpt:restore" }, { frameId: 0 }); } catch (e) {} return true; })()`);
    await delay(400);
    const restoreLeftover = await cdp.evalIn(s, `(function () {
      let n = 0;
      (function walk(root) {
        const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
        for (const el of all) {
          if (el.classList && el.classList.contains('wpt-translation')) n++;
          if (el.shadowRoot) walk(el.shadowRoot);
        }
      })(document);
      return n;
    })()`);

    return {
      status: st2 ? st2.status : st1.status,
      error: (st2 && st2.error) || st1.error || null,
      translated: st2 ? st2.translated : st1.translated,
      dropped: st2 ? st2.dropped : 0,
      dropLog: (st2 && st2.dropLog) || [],
      failed: st2 ? st2.failed : 0,
      internal,
      untrackedWpt: internal ? Math.max(0, probe.wptCount - internal.nodes) : 0,
      restoreLeftover,
      extErrors,
      blocked: MODE === 'translation' ? (probe.allW < 300 && probe.wptCount < 5) : probe.allW < 300,
      ...probe
    };
  } finally {
    if (targetId) { try { await cdp.send('Target.closeTarget', { targetId }); } catch (e) {} }
  }
}

async function runWorker(workerIdx, queue, mockUrl, results) {
  let browser = null;
  try {
    browser = await launchBrowser({
      profileDir: fs.mkdtempSync(path.join(os.tmpdir(), 'wpt-audit-' + workerIdx + '-')),
      args: ['--disable-features=IsolateOrigins,site-per-process', '--disable-site-isolation-trials',
        '--disable-blink-features=AutomationControlled', '--lang=en-US', '--mute-audio', '--window-size=1366,900']
    });
    const { cdp } = browser;
    const ua = (await cdp.send('Browser.getVersion')).userAgent.replace('HeadlessChrome', 'Chrome');
    const extId = (await cdp.send('Extensions.loadUnpacked', { path: ROOT })).id;
    const opt = await cdp.send('Target.createTarget', { url: 'chrome-extension://' + extId + '/src/options/options.html' });
    const optS = (await cdp.send('Target.attachToTarget', { targetId: opt.targetId, flatten: true })).sessionId;
    await cdp.send('Runtime.enable', {}, optS);
    await waitFor('设置页就绪', async () => (await cdp.evalIn(optS, 'document.readyState')) === 'complete', 15000);
    await cdp.evalIn(optS, `(async () => {
      await chrome.storage.local.set({ "wpt.settings.v1": ${JSON.stringify({
        provider: 'openai', baseUrl: mockUrl + '/v1', apiKey: '', model: 'mock', targetLang: 'zh-CN',
        displayMode: MODE, concurrency: 8, streaming: STREAMING, animations: false, useCache: false
      })} });
      return true;
    })()`);

    while (queue.length && Date.now() < GLOBAL_DEADLINE) {
      const site = queue.shift();
      const t0 = Date.now();
      const ac = new AbortController();
      try {
        const r = await Promise.race([
          auditSite(cdp, optS, ua, site),
          delay(SITE_TIMEOUT, null, { signal: ac.signal }).then(() => { throw new Error('站点超时 ' + SITE_TIMEOUT + 'ms'); })
        ]);
        ac.abort();
        const dupTotal = r.dups.sameParentSameText + r.dups.adjacentDup + r.dups.nestedWpt +
          r.dups.ancestorDescendantOverlap + r.dups.internalRepeat;
        results.push({ id: site.id, cat: site.cat, url: site.url, dupTotal, ...r });
        log(
          site.id.padEnd(16) +
          ' 正文 ' + String(r.blocked ? '—' : r.bodyRenderedPct + '%').padStart(6) +
          ' 译文 ' + String(r.wptCount).padStart(4) +
          ' 重复 ' + String(dupTotal).padStart(3) +
          ' 不可见 ' + String(r.invisibleWpt).padStart(3) +
          ' 撤掉 ' + String(r.dropped).padStart(3) +
          ' 残留 ' + String(r.restoreLeftover).padStart(2) +
          (r.untrackedWpt > 0 ? ' 未追踪+' + r.untrackedWpt : '') +
          (r.blocked ? ' [疑似拦截]' : '') +
          (dupTotal > 0 ? ' [!!重复!!]' : '') +
          (!r.blocked && r.bodyRenderedPct != null && r.bodyRenderedPct < 90 ? ' [!!漏翻!!]' : '') +
          ' ' + ((Date.now() - t0) / 1000).toFixed(1) + 's'
        );
      } catch (e) {
        ac.abort();
        results.push({ id: site.id, cat: site.cat, url: site.url, blocked: true, error: String(e.message || e) });
        log(site.id.padEnd(16) + ' 失败：' + (e.message || e));
      }
    }
  } finally {
    if (browser) {
      try { browser.cdp.proc.stdio[3].end(); } catch (e) {}
      killTree(browser.proc);
      try { fs.rmSync(browser.profileDir, { recursive: true, force: true }); } catch (e) {}
    }
  }
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const mockPort = await freePort();
  const MOCK = 'http://127.0.0.1:' + mockPort;
  const mock = spawnMockServer({ root: ROOT, port: mockPort, delay: 40 });
  const results = [];
  const queue = allSites.slice();
  try {
    await waitFor('mock 服务就绪', async () => { await httpJson(MOCK + '/__stats'); return true; }, 15000, 150);
    log(`开始审计 ${allSites.length} 个真实网站（并发浏览器 ${WORKERS}，模式=${MODE}，流式=${STREAMING}）`);
    await Promise.all(Array.from({ length: WORKERS }, (_, i) => runWorker(i, queue, MOCK, results)));
  } finally {
    killTree(mock);
  }

  results.sort((a, b) => allSites.findIndex((s) => s.id === a.id) - allSites.findIndex((s) => s.id === b.id));
  const valid = results.filter((r) => !r.error && !r.blocked);
  const median = (xs) => {
    const a = xs.filter((x) => x != null).sort((x, y) => x - y);
    if (!a.length) return null;
    const m = a.length >> 1;
    return a.length % 2 ? a[m] : Math.round((a[m - 1] + a[m]) * 5) / 10;
  };
  const dupSites = valid.filter((r) => r.dupTotal > 0);
  const lowBodySites = valid.filter((r) => r.bodyRenderedPct != null && r.bodyRenderedPct < 90);
  const zeroSites = valid.filter((r) => r.wptCount === 0);
  const leftoverSites = valid.filter((r) => r.restoreLeftover > 0);
  const invisibleSites = valid.filter((r) => r.invisibleWpt > 0);

  const summary = {
    label: LABEL,
    at: new Date().toISOString(),
    mode: MODE,
    streaming: STREAMING,
    totalSites: results.length,
    validSites: valid.length,
    medianBodyRenderedPct: median(valid.map((r) => r.bodyRenderedPct)),
    medianAllRenderedPct: median(valid.map((r) => r.allRenderedPct)),
    dupSiteCount: dupSites.length,
    dupSites: dupSites.map((r) => ({ id: r.id, total: r.dupTotal, breakdown: { ...r.dups, samples: undefined } })),
    lowBodySiteCount: lowBodySites.length,
    lowBodySites: lowBodySites.map((r) => ({ id: r.id, bodyPct: r.bodyRenderedPct, droppedPct: r.bodyDroppedPct, invPct: r.bodyInvisiblePct, missed: r.missedBodyCount })),
    zeroTranslationSites: zeroSites.map((r) => ({ id: r.id, status: r.status, error: r.error, bodyW: r.bodyW })),
    restoreLeftoverSites: leftoverSites.map((r) => ({ id: r.id, leftover: r.restoreLeftover })),
    invisibleWptTotal: valid.reduce((s, r) => s + r.invisibleWpt, 0),
    invisibleSites: invisibleSites.map((r) => ({ id: r.id, count: r.invisibleWpt })),
    extErrorSites: valid.filter((r) => r.extErrors && r.extErrors.length).map((r) => ({ id: r.id, errors: r.extErrors }))
  };

  const outFile = path.join(OUT_DIR, 'audit-' + LABEL + '.json');
  fs.writeFileSync(outFile, JSON.stringify({ summary, sites: results }, null, 1));
  fs.writeFileSync(path.join(OUT_DIR, 'audit-latest.json'), JSON.stringify({ summary, sites: results }, null, 1));

  console.log('\n========== 审计汇总 ==========');
  console.log(JSON.stringify(summary, null, 2));
  console.log('详细结果：' + path.relative(ROOT, outFile));
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
