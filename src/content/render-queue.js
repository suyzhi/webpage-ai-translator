/*
 * AI 网页翻译 — 分帧渲染队列、裁切复查与瀑布流重排兜底。
 *  - 每帧预算约 10 ms，读写分离（先批量规划并创建离线节点，再统一插入 DOM），大页面不卡顿；
 *  - 渲染后的下一帧统一检查被定高容器裁切的译文，自动改行内 / 移到容器后 / 撤掉并挂悬停提示；
 *  - 若翻译前无横向滚动而翻译后出现（瀑布流脚本按加载高度排布），补发 resize 让页面自行重排。
 */
(function () {
  'use strict';
  const NS = globalThis.WPT || (globalThis.WPT = /** @type {any} */ ({}));
  if (NS.RenderQueue) return;

  const U = NS.util;
  const FRAME_BUDGET_MS = 10;
  const SLICE = 40;

  /**
   * 下一帧执行。拿不到帧时（后台标签页暂停 rAF；滚出视口的 iframe 也不触发 rAF）由定时器兜底：
   * 隐藏页面直接用 hiddenDelay，可见页面 100 ms 内没等到帧也照常执行。返回取消函数。
   * @param {() => void} fn
   * @param {number} [hiddenDelay]
   * @returns {() => void}
   */
  function nextFrame(fn, hiddenDelay) {
    let done = false;
    let raf = 0;
    /** @type {any} */
    let timer = 0;
    function run() {
      if (done) return;
      done = true;
      if (raf) cancelAnimationFrame(raf);
      clearTimeout(timer);
      fn();
    }
    if (document.hidden) timer = setTimeout(run, hiddenDelay || 0);
    else { raf = requestAnimationFrame(run); timer = setTimeout(run, 100); }
    return function () { done = true; if (raf) cancelAnimationFrame(raf); clearTimeout(timer); };
  }

  function hasHScroll() {
    const d = document.documentElement;
    return !!d && d.scrollWidth > window.innerWidth + 1;
  }

  /**
   * 创建分帧渲染与裁切复查控制器。
   * @param {WptRenderQueueDeps} deps
   * @returns {WptRenderQueueApi}
   */
  function create(deps) {
    /** @type {Array<[number, string, HTMLElement?]>} */
    const queue = [];
    /** @type {(() => void) | null} */
    let cancelRaf = null;
    /** @type {HTMLElement[]} */
    let clipCheck = [];
    /** @type {(() => void) | null} */
    let cancelClip = null;
    let dropped = 0;
    /** @type {string[]} */
    let dropLog = [];
    /** @type {Array<[Element, string]>} */
    let titled = [];
    let hScroll0 = false;
    let relayouts = 0;
    /** @type {any} */
    let relayoutTimer = 0;

    function schedule() {
      if (cancelRaf || !queue.length) return;
      cancelRaf = nextFrame(flush, 0);
    }

    /** @param {[number, string, HTMLElement?]} entry */
    function push(entry) {
      queue.push(entry);
    }

    /*
     * 防重复：框架有时会把我们的译文节点「移走再放回」（先触发删除记录），
     * 或者 cloneNode 复制出脱离 nodeUnit 追踪的副本。
     * 优先认领仍在页面上、属于该单元（或未归属且文本相同的孤儿）的旧节点，并清理多余副本。
     */
    /**
     * @param {WptUnit} u
     * @param {HTMLElement | null | undefined} hint
     * @param {string} [text]
     * @returns {HTMLElement | null}
     */
    function adoptStray(u, hint, text) {
      /** @type {HTMLElement | null} */
      let keep = hint && hint.isConnected ? hint : null;
      /** @type {HTMLElement[]} */
      const candidates = [];
      if (u.el && u.el.querySelectorAll) {
        const inside = u.el.querySelectorAll('.wpt-translation');
        for (let i = 0; i < inside.length; i++) candidates.push(/** @type {HTMLElement} */ (inside[i]));
      }
      const sibTargets = [u.el];
      if (u.plan && u.plan.target && u.plan.target !== u.el) sibTargets.push(u.plan.target);
      for (let t = 0; t < sibTargets.length; t++) {
        const base = sibTargets[t];
        if (!base) continue;
        for (let s = base.nextElementSibling, k = 0; s && k < 6; s = s.nextElementSibling, k++) {
          if (!s.classList || !s.classList.contains('wpt-translation')) break;
          candidates.push(/** @type {HTMLElement} */ (s));
        }
      }
      const seen = new Set();
      for (let i = 0; i < candidates.length; i++) {
        const node = candidates[i];
        if (seen.has(node)) continue;
        seen.add(node);
        const owner = deps.getUnitByNode(node);
        const isDirectChild = node.parentNode === u.el || (u.plan && node.parentNode === u.plan.target);
        const sameOwner = owner === u;
        const orphanMatch = !owner && (isDirectChild || (text != null && node.textContent === text));
        if (!sameOwner && !orphanMatch) continue;
        if (!keep) keep = node;
        else if (node !== keep && node.parentNode) node.parentNode.removeChild(node);   // 多余的副本直接清掉
      }
      return keep;
    }

    const flush = deps.timed('renderMax', flushNow);
    function flushNow() {
      cancelRaf = null;
      const settings = deps.getSettings();
      const R = NS.Renderer;
      if (!queue.length || !settings || !R) return;
      const only = deps.onlyTranslation();
      const animate = settings.animations && !R.reducedMotion();
      const budget = document.hidden ? Infinity : FRAME_BUDGET_MS;
      const t0 = performance.now();
      let stagger = 0;

      while (queue.length && performance.now() - t0 < budget) {
        const slice = queue.splice(0, SLICE);
        // 读阶段：规划位置、创建（未挂载的）译文节点 —— 只读样式，不触发重排
        const jobs = [];
        const batchIds = new Set();
        const batchEls = new Set();
        for (let i = 0; i < slice.length; i++) {
          const id = slice[i][0];
          const text = slice[i][1];
          const u = deps.getUnit(id);
          if (!u || u.dead) continue;
          if (u.isTitle) {
            if (settings.translateTitle && text) document.title = text;
            continue;
          }
          if (batchIds.has(u.id) || (u.el && batchEls.has(u.el))) continue;
          const existing = deps.getNode(u.id) || adoptStray(u, slice[i][2], text);
          if (existing && existing.isConnected) {
            deps.setNode(u.id, existing, u);
            if (existing.textContent !== text) existing.textContent = text;
            batchIds.add(u.id);
            if (u.el) batchEls.add(u.el);
            continue;
          }
          if (!u.el || !u.el.isConnected) { deps.removeLoader(u); continue; }
          // 模型原样返回（人名、品牌、代码等）：不重复显示
          if (U.sameText(text, u.text)) {
            u.same = true;
            deps.removeLoader(u);
            deps.unobserveIO(u.el);
            continue;
          }
          batchIds.add(u.id);
          batchEls.add(u.el);
          const plan = u.plan || (u.plan = R.plan(u, only));
          jobs.push({ u: u, node: R.create(u.el, text, settings, plan), plan: plan });
        }
        // 写阶段
        for (let i = 0; i < jobs.length; i++) {
          const j = jobs[i];
          const cur = deps.getNode(j.u.id);
          if (cur && cur.isConnected) continue;
          deps.removeLoader(j.u);
          const mode = R.insert(j.node, j.u, j.plan);
          if (!mode) continue;
          deps.setNode(j.u.id, j.node, j.u);
          if (only && !j.u.hidden) j.u.hidden = R.hideOriginal(j.u, j.node);
          if (animate && j.u.visible) R.animate(j.node, Math.min(stagger++ * 45, 360));
          if (j.u.el) deps.unobserveIO(j.u.el);
          if (!only) clipCheck.push(j.node);
        }
      }
      deps.discardOwnMutations();
      if (deps.isChild && deps.nodeCount()) deps.onChildRendered();
      scheduleClipCheck();
      schedule();
      deps.onProgress();
    }

    /*
     * 被裁切兜底：固定高度 + overflow 的容器里（横向导航条、限高卡片），块级译文会被截掉。
     * 渲染后的下一帧统一检查（先全部读、再全部写），被裁切的改为行内 / 移到容器之后 / 悬停提示。
     */
    function scheduleClipCheck() {
      if (cancelClip || !clipCheck.length) return;
      cancelClip = nextFrame(checkClipped, 50);
    }

    /* 撤掉的译文不丢：挂到原文的悬停提示上（不占位置；原文或其外层已有提示的不覆盖） */
    /**
     * @param {WptUnit} u
     * @param {string} why
     * @param {string | null} text
     */
    function noteDrop(u, why, text) {
      dropped++;
      if (dropLog.length < 40) dropLog.push(why + ': ' + String(u.text || '').slice(0, 40));
      const el = u.el;
      if (!el || !text || !el.closest || el.closest('[title]')) return;
      el.setAttribute('title', text);
      titled.push([el, text]);
    }

    const checkClipped = deps.timed('clipMax', checkClippedNow);
    function checkClippedNow() {
      cancelClip = null;
      const list = clipCheck;
      clipCheck = [];
      const settings = deps.getSettings();
      const R = NS.Renderer;
      if (!settings || !R || deps.onlyTranslation()) return;
      /** @type {Array<[WptUnit, HTMLElement, WptPlan | null]>} */
      const fix = [];
      /** @type {Array<[WptUnit, HTMLElement, string]>} */
      const drop = [];
      /** @type {HTMLElement[]} */
      const realign = [];
      /** @type {HTMLElement[]} */
      const truncate = [];

      for (let i = 0; i < list.length; i++) {
        const node = list[i];
        const u = node.isConnected ? deps.getUnitByNode(node) : null;
        if (!u || u.dead || !u.el) continue;
        // 入场动画（上浮 + 位移）期间矩形带着 transform，会被误判为溢出：动画结束后再查
        const anims = typeof node.getAnimations === 'function' ? node.getAnimations() : [];
        if (anims.length) {
          Promise.all(anims.map(function (a) { return a.finished; })).catch(function () {}).then(function () {
            clipCheck.push(node);
            scheduleClipCheck();
          });
          continue;
        }
        if (u.plan && u.plan.nav) {
          // 导航条里的行内译文放不下：直接撤掉，不再尝试别的位置
          if (R.navMisfit(node, u.el)) drop.push([u, node, 'nav']);
          continue;
        }
        const isInlinePlan = !!(u.plan && (u.plan.mode === 'inline' || u.plan.inline));
        if (isInlinePlan && !u.clipFallback) {
          const ibox = R.clipBox(node, u.el);
          if (ibox) {
            // 横向被裁切（未纵向超出）：优先改到原文下方单独成行，避免侧栏 / 窄按钮右侧截断
            const nr = node.getBoundingClientRect();
            const ar = ibox.getBoundingClientRect();
            const hClipOnly = nr.right > ar.right + 2 && nr.bottom <= ar.bottom + 2;
            const p = hClipOnly ? R.stackPlan(u) : R.afterClipPlan(u, ibox, true);
            if (p) fix.push([u, node, p]);
            else drop.push([u, node, 'inline']);
          } else if (R.inlineWrapped && R.inlineWrapped(node, u.el)) {
            // 非导航条里的行内译文丑陋折行 / 被 flex 挤成两列：自动升级为干净的上下堆叠
            const sp = R.stackPlan(u);
            if (sp) fix.push([u, node, sp]);
          }
          continue;
        }
        const box = R.clipBox(node, u.el);
        // 长段落改行内也放不下：优先移到定高容器之后（同样在读阶段算好位置）
        if (box) fix.push([u, node, u.clipFallback ? null : R.afterClipPlan(u, box)]);
        else if (node.style.display === 'block' && R.narrowPillar && R.narrowPillar(node)) {
          // 被 flex 兄弟挤成 1–2 字宽的高柱子：极窄则挂悬停提示，否则收成单行省略
          if (node.getBoundingClientRect().width < 28) drop.push([u, node, 'pillar']);
          else truncate.push(node);
        }
        else if (node.style.display === 'block' && R.centeredMisfit(node, u.el)) realign.push(node);
      }

      for (let i = 0; i < realign.length; i++) realign[i].style.textAlign = 'start';
      for (let i = 0; i < truncate.length; i++) {
        const tn = truncate[i];
        tn.style.whiteSpace = 'nowrap';
        tn.style.overflow = 'hidden';
        tn.style.textOverflow = 'ellipsis';
        if (!tn.getAttribute('title')) tn.setAttribute('title', tn.textContent || '');
      }
      for (let i = 0; i < drop.length; i++) {
        const du = drop[i][0];
        drop[i][1].remove();
        if (du.styled && R.restoreStyles) { R.restoreStyles(du.styled); du.styled = null; }
        deps.deleteNode(du.id);
        noteDrop(du, drop[i][2], drop[i][1].textContent);
      }
      for (let i = 0; i < fix.length; i++) {
        const u = fix[i][0];
        const node = fix[i][1];
        node.remove();
        if (u.styled && R.restoreStyles) { R.restoreStyles(u.styled); u.styled = null; }
        if (u.clipFallback) {
          // 兜底调整后仍被截（容器太窄或定高）：宁可不显示，也不留半截碎片
          deps.deleteNode(u.id);
          noteDrop(u, 'fallback', node.textContent);
          continue;
        }
        const fallbackTarget = (u.plan && u.plan.target && u.plan.target.isConnected !== false) ? u.plan.target : u.el;
        let fcs = null;
        try { fcs = getComputedStyle(fallbackTarget); } catch (e) {}
        const isRow = !!(fcs && fcs.display && ((fcs.display.indexOf('flex') >= 0 && String(fcs.flexDirection || 'row').indexOf('column') !== 0) || fcs.display.indexOf('grid') >= 0));
        const plan = fix[i][2] || { mode: 'inline', target: fallbackTarget, typo: null, only: false, flexInline: isRow, nowrap: isRow && fcs.whiteSpace === 'nowrap' };
        const repl = R.create(u.el, node.textContent || '', settings, plan);
        if (!R.insert(repl, u, plan)) { deps.deleteNode(u.id); continue; }
        u.plan = plan;
        u.clipFallback = true;
        deps.setNode(u.id, repl, u);
        clipCheck.push(repl);                      // 再查一次
      }
      // 翻译原本无横向滚动的页面后，若顶栏横向导航条把页面撑出横向滚动条，从最右侧依次把导航译文转为悬停提示
      if (!hScroll0 && hasHScroll()) {
        const vw = window.innerWidth || 0;
        const doc = document.documentElement;
        const navNodes = [];
        for (let i = 0; i < list.length; i++) {
          const n = list[i];
          if (!n || !n.isConnected) continue;
          const u = deps.getUnitByNode(n);
          if (!u || u.dead || !u.plan || !u.plan.nav) continue;
          const bar = u.el && u.el.closest ? (u.el.closest('header') || u.el.closest('nav,[role="navigation"],[role="menubar"],[role="tablist"]')) : null;
          if (bar && bar.getBoundingClientRect) {
            const br = bar.getBoundingClientRect();
            if (br.right <= vw + 1 && bar.scrollWidth <= vw + 1) continue;
          }
          navNodes.push([n.getBoundingClientRect().right, u, n]);
        }
        if (navNodes.length) {
          navNodes.sort(function (a, b) { return b[0] - a[0]; });
          for (let i = 0; i < navNodes.length && hasHScroll(); i++) {
            const nu = navNodes[i][1], nn = navNodes[i][2];
            const p = nn.parentNode;
            if (!p) continue;
            const sw0 = doc ? doc.scrollWidth : 0;
            const ref = nn.nextSibling;
            p.removeChild(nn);
            const sw1 = doc ? doc.scrollWidth : 0;
            if (sw1 >= sw0) {
              // 移除该导航译文并未缩小页面宽度（横向滚动由瀑布流等其它区域引起）：原样放回
              p.insertBefore(nn, ref);
              continue;
            }
            if (nu.styled && R.restoreStyles) { R.restoreStyles(nu.styled); nu.styled = null; }
            deps.deleteNode(nu.id);
            noteDrop(nu, 'nav-overflow', nn.textContent);
          }
        }
      }
      deps.discardOwnMutations();
      scheduleClipCheck();
      scheduleRelayout();
    }

    function captureHScroll() {
      hScroll0 = hasHScroll();
    }

    /*
     * 页面脚本按加载时的高度排好的布局（瀑布流 / masonry：定高的纵向换行 flex），
     * 加了译文之后内容变高、多出一列，整页出现横向滚动条。这类脚本都监听 resize：
     * 翻译前没有横向滚动、翻译后出现了，就补发一次 resize 让页面自己重新排版。
     * 流式翻译会分很多次落地：翻译中等安静 1 s 再发，完成时再查一次；每页最多 5 次。
     */
    function scheduleRelayout() {
      if (hScroll0 || relayouts >= 5) return;
      clearTimeout(relayoutTimer);
      const wait = deps.getStatus() === NS.STATUS.TRANSLATING ? 1000 : 300;
      relayoutTimer = setTimeout(function () {
        if (!deps.nodeCount() || !hasHScroll()) return;
        relayouts++;
        try { window.dispatchEvent(new Event('resize')); } catch (e) {}
      }, wait);
    }

    function reset() {
      titled.forEach(function (x) { if (x[0].getAttribute('title') === x[1]) x[0].removeAttribute('title'); });
      titled = [];
      clearTimeout(relayoutTimer);
      relayoutTimer = 0;
      if (relayouts) { relayouts = 0; try { window.dispatchEvent(new Event('resize')); } catch (e) {} }
      queue.length = 0;
      if (cancelRaf) { cancelRaf(); cancelRaf = null; }
      clipCheck = [];
      if (cancelClip) { cancelClip(); cancelClip = null; }
      dropped = 0;
      dropLog = [];
    }

    return {
      push: push,
      schedule: schedule,
      captureHScroll: captureHScroll,
      scheduleRelayout: scheduleRelayout,
      reset: reset,
      dropped: function () { return dropped; },
      dropLog: function () { return dropLog; }
    };
  }

  NS.RenderQueue = { create: create, nextFrame: nextFrame };
})();
