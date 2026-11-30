/*
 * 翻译引擎（后台核心）
 *
 * 关键设计：
 *  1. 去重          —— 页面内相同文本只请求一次，结果广播给所有副本（含后续增量加入的副本）；
 *  2. 缓存          —— hash(系统提示词 + 原文) 为键，命中直接秒回；
 *  3. 批量协议      —— 每段一行「N|文本」，一次请求翻译多个段落，显著降低往返开销（见 prompt.js）；
 *  4. 占位符保护    —— URL / 邮箱 / 模板变量先替换为 ⟦n⟧，避免被模型改写；
 *  5. 并发控制      —— 同一端点 + 密钥的所有任务共享一个限流器（跨标签页），
 *                      429 时 AIMD 降速 + 全局冷却，而不是各批次各自重试形成 429 风暴；
 *  6. 增量追加      —— 任务运行中可 add() 新段落（SPA / 无限滚动），不打断在途请求；
 *  7. 失败自愈      —— 返回格式错误 / 上下文超限时自动二分拆分，最终退化到逐条翻译；
 *                      限流 / 网络 / 服务端错误不拆分（拆分只会把请求数翻倍，雪上加霜）；
 *  8. 快速失败      —— 401/403/404 判定为致命错误，立即中止全部请求，避免无谓消耗。
 */
(function () {
  'use strict';
  const NS = globalThis.WPT || (globalThis.WPT = /** @type {any} */ ({}));
  if (NS.Engine) return;
  const U = NS.util;

  // 默认批次上限 64（最大 120），深度 7（2^7=128）可把整批里唯一触发审核 / 异常的 1 段隔离出来，避免连累相邻 8 段
  const MAX_SPLIT_DEPTH = 7;
  const RATE_LIMIT_EXTRA_RETRIES = 4;   // 429 额外重试次数（冷却由共享限流器统一处理）

  /* 限流器按「供应商 + 端点 + 密钥」共享；密钥只参与哈希，不以明文作为键保存 */
  const limiters = new Map();
  function limiterFor(settings) {
    const key = (settings.provider || '') + '|' + U.joinUrl(settings.baseUrl, '') + '|' + U.hashText(settings.apiKey || '');
    let l = limiters.get(key);
    if (!l) { l = new U.Limiter(settings.concurrency); limiters.set(key, l); }
    else l.setMax(settings.concurrency);
    return l;
  }

  function Engine(opts) {
    const o = opts || {};
    const self = this;
    this.settings = o.settings;
    this.cache = o.cache;
    this.onResults = o.onResults || function () {};
    this.onProgress = o.onProgress || function () {};
    this.onFatal = o.onFatal || function () {};
    this.onUsage = o.onUsage || function () {};
    this.log = o.log || function () {};
    this.limiter = o.limiter || limiterFor(this.settings);
    this.quickStart = o.quickStart !== false;   // 用户发起的首轮翻译：首批切小，首屏更快
    this.ctrl = new AbortController();
    this.signal = this.ctrl.signal;
    this.stopped = false;
    this.finished = false;
    this.fatalError = null;
    this.systemPrompt = NS.prompt.buildSystem(this.settings);
    this.glossary = null;          // 本页术语表 [{ term, to, re }]；null = 尚未就绪
    this.glossaryWait = null;
    this.firstCall = true;
    if (this.settings.pageGlossary && o.terms && o.terms.length >= 2) this.startGlossary(o.terms);
    this.stats = { total: 0, done: 0, cached: 0, failed: 0, requests: 0, batches: 0, startedAt: Date.now(),
      usage: { input: 0, output: 0, cached: 0 } };
    this.failedIds = [];
    this.entries = new Map();      // 规范化原文 -> { text, ids, cacheKey, state: pending|done|failed, result }
    this.work = [];                // 全部待请求项（用于停止时统计）
    this.queue = [];               // 待执行批次
    this.workers = 0;
    this.adding = 0;
    this.ref = 0;
    this._resolveIdle = null;
    this.idle = new Promise(function (resolve) { self._resolveIdle = resolve; });
  }

  Engine.limiterFor = limiterFor;

  /*
   * 本页术语表：与首批并行请求；首批（首屏）不等它，其余批次最多等 GLOSSARY_WAIT_MS，超时或失败就照常翻译。
   */
  const GLOSSARY_WAIT_MS = 2500;
  Engine.prototype.startGlossary = function (terms) {
    const self = this;
    const meta = {};
    this.glossaryDeadline = Date.now() + GLOSSARY_WAIT_MS;
    this.glossaryWait = NS.providers.call(this.settings, {
      system: NS.prompt.glossarySystem(this.settings),
      user: NS.prompt.glossaryUser(terms),
      maxTokens: 512
    }, this.signal, meta).then(function (raw) {
      self.glossary = NS.prompt.parseGlossary(raw, terms);
      self.log('本页术语表：' + self.glossary.map(function (e) { return e.term + '→' + e.to; }).join('，'));
    }, function (e) {
      self.glossary = [];
      self.log('术语表请求失败，照常翻译：' + U.describeError(e));
    }).then(function () {
      if (meta.usage) self.addUsage(meta.usage);
    });
  };

  Engine.prototype.systemFor = async function (batch) {
    const first = this.firstCall;
    this.firstCall = false;
    if (!this.glossaryWait) return this.systemPrompt;
    if (this.glossary === null && !first) {
      const left = this.glossaryDeadline - Date.now();
      if (left > 0) await Promise.race([this.glossaryWait, new Promise(function (r) { setTimeout(r, left); })]);
    }
    const g = this.glossary;
    if (!g || !g.length) return this.systemPrompt;
    const hit = g.filter(function (e) { return batch.some(function (it) { return e.re.test(it.sourceProtected); }); });
    return hit.length ? this.systemPrompt + NS.prompt.glossarySection(hit) : this.systemPrompt;
  };

  Engine.prototype.stop = function () {
    this.stopped = true;
    try { this.ctrl.abort(U.abortError()); } catch (e) {}
    this.checkIdle();
  };

  Engine.prototype.setFatal = function (err) {
    if (!this.fatalError) {
      this.fatalError = err;
      this.log('fatal: ' + (err && err.message));
      try { this.onFatal(err); } catch (e) {}
    }
    this.stopped = true;
    try { this.ctrl.abort(U.abortError()); } catch (e) {}
  };

  /* ---------------- 主流程 ---------------- */
  Engine.prototype.run = function (items) {
    this.add(items);
    this.checkIdle();
    return this.idle;
  };

  Engine.prototype.whenIdle = function () { return this.idle; };

  /* 追加段落；引擎已结束时返回 false，由调用方新建引擎 */
  Engine.prototype.add = function (items) {
    if (this.finished || this.stopped) return false;
    const self = this;
    this.adding++;
    this.addAsync(items || []).catch(function (e) {
      self.log('追加失败：' + U.describeError(e));
    }).then(function () {
      self.adding--;
      self.pump();
      self.checkIdle();
    });
    return true;
  };

  Engine.prototype.addAsync = async function (list) {
    const settings = this.settings;
    this.stats.total += list.length;
    if (!list.length) return;

    // 1) 去重：相同原文只翻译一次；与在途 / 已完成条目合并
    const fresh = [];
    const immediate = [];
    for (let i = 0; i < list.length; i++) {
      const id = list[i].id;
      const t = U.normalizeText(list[i].text);
      if (!t) { this.stats.done++; continue; }
      let e = this.entries.get(t);
      if (e) {
        if (e.state === 'done') { immediate.push([id, e.result]); this.stats.done++; }
        else if (e.state === 'failed') { this.stats.done++; this.stats.failed++; this.failedIds.push(id); }
        else e.ids.push(id);                 // 在途：结果落地时一并分发
        continue;
      }
      e = { text: t, ids: [id], cacheKey: this.cache.key(this.systemPrompt, t), state: 'pending', result: null };
      this.entries.set(t, e);
      fresh.push(e);
    }
    if (immediate.length) { this.onResults(immediate); this.onProgress(this.stats); }
    if (!fresh.length) return;

    // 2) 缓存命中：立即回填（此处 await 期间追加的同文副本会进入 e.ids，一并回填）
    const pending = [];
    if (settings.useCache) {
      const cached = await this.cache.getMany(fresh.map(function (e) { return e.cacheKey; }));
      const hits = [];
      for (let i = 0; i < fresh.length; i++) {
        const e = fresh[i];
        const v = cached.get(e.cacheKey);
        if (typeof v === 'string' && !this.stopped) {
          // 历史缓存中若残留异常复读译文，视作未命中并清理，自动重译自愈
          if (U.isRepetitiveTranslation && U.isRepetitiveTranslation(e.text, v)) {
            if (typeof this.cache.dropKey === 'function') this.cache.dropKey(e.cacheKey);
            pending.push(e);
            continue;
          }
          e.state = 'done';
          e.result = v;
          this.stats.cached++;
          this.stats.done += e.ids.length;
          for (let j = 0; j < e.ids.length; j++) hits.push([e.ids[j], v]);
        } else {
          pending.push(e);
        }
      }
      if (hits.length) { this.onResults(hits); this.onProgress(this.stats); }
    } else {
      for (let i = 0; i < fresh.length; i++) pending.push(fresh[i]);
    }
    if (!pending.length) return;

    // 3) 组装批量请求项（占位符保护）
    const work = [];
    for (let i = 0; i < pending.length; i++) {
      const e = pending[i];
      const prot = U.protectTokens(e.text);
      work.push({
        ref: ++this.ref,
        entry: e,
        sourceProtected: prot.text,
        tokens: prot.tokens,
        ids: e.ids,
        cost: U.visualLength(e.text)
      });
    }
    for (let i = 0; i < work.length; i++) this.work.push(work[i]);

    // 4) 打包（顺序即内容脚本给出的「视口优先」顺序）。
    //    「首批更小」只用于整个任务的第一批：增量追加（滚动、动态内容）若每次都切出小首批，
    //    每个小请求都要重复携带一遍系统提示词，纯属浪费 token。
    const batches = U.planBatches(work, {
      maxChars: settings.batchChars,
      maxItems: settings.batchItems,
      firstBatchChars: this.quickStart && !this.stats.batches ? settings.firstBatchChars : settings.batchChars
    });
    this.stats.batches += batches.length;
    for (let i = 0; i < batches.length; i++) this.queue.push(batches[i]);
    this.log('新增 ' + work.length + ' 段 / ' + batches.length + ' 批 / 并发 ' + settings.concurrency);
  };

  /* 工作协程：每个引擎最多 concurrency 个；真实 HTTP 并发由共享限流器约束 */
  Engine.prototype.pump = function () {
    const width = Math.max(1, Math.round(this.settings.concurrency) || 1);
    while (!this.stopped && this.workers < width && this.queue.length) {
      this.workers++;
      this.worker();
    }
  };

  Engine.prototype.worker = async function () {
    try {
      while (!this.stopped && this.queue.length) {
        const batch = this.queue.shift();
        try { await this.translateBatch(batch, 0, false); }
        catch (e) { if (!U.isAbort(e)) this.log('批次异常：' + U.describeError(e)); }
      }
    } finally {
      this.workers--;
      this.checkIdle();
    }
  };

  Engine.prototype.checkIdle = function () {
    if (this.finished || this.workers > 0 || this.adding > 0) return;
    if (this.queue.length && !this.stopped) return;
    this.finished = true;
    this.finalize();
  };

  Engine.prototype.finalize = async function () {
    // 致命错误 / 主动取消时，未完成的片段计入 failed，保证 done === total 的统计自洽
    if (this.stopped) {
      for (let i = 0; i < this.work.length; i++) {
        const it = this.work[i];
        if (!it.done) {
          it.done = true;
          it.entry.state = 'failed';
          this.stats.failed += it.ids.length;
          this.stats.done += it.ids.length;
        }
      }
    }
    // 任务结束立即落盘：Service Worker 随时可能被回收，不能依赖防抖
    try { await this.cache.flush(); } catch (e) {}
    this.stats.finishedAt = Date.now();
    this._resolveIdle(this.stats);
  };

  /* ---------------- 单批翻译（含重试与拆分） ---------------- */
  Engine.prototype.translateBatch = async function (batch, depth, penalizeRepeat) {
    if (this.stopped) return;
    const maxRetries = this.settings.maxRetries;
    let pending = batch;
    let lastErr = null;
    let rateLimited = 0;
    let antiRepeat = !!penalizeRepeat;

    for (let attempt = 0; attempt <= maxRetries && pending.length; attempt++) {
      if (this.stopped) return;
      pending = pending.filter(notDone);              // 流式中途失败时，已落地的段落不再重发
      if (!pending.length) return;
      try {
        const parsed = await this.callOnce(pending, antiRepeat);
        const missing = [];
        let repetitiveCount = 0;
        for (let i = 0; i < pending.length; i++) {
          const it = pending[i];
          if (it.done) continue;
          const got = parsed.get(it.ref);
          if (typeof got === 'string' && got.length) {
            const res = this.pushResult(it, got);
            if (res === 'ok') continue;
            if (res === 'repetitive') repetitiveCount++;
          }
          missing.push(it);
        }
        if (!missing.length) return;
        /** @type {WptError} */
        const missErr = new Error(repetitiveCount
          ? '模型输出疑似异常复读（' + repetitiveCount + ' 段），已拒收并重试'
          : '模型返回缺少 ' + missing.length + ' 个片段');
        missErr.retryable = true;
        missErr.malformed = true;
        if (repetitiveCount) {
          missErr.repetitive = true;
          antiRepeat = true;
          this.log(missErr.message);
        }
        lastErr = missErr;
        pending = missing;
      } catch (err) {
        if (U.isAbort(err) || this.stopped) return;
        if (err.fatal) { this.setFatal(err); return; }
        lastErr = err;
        if (!err.retryable) break;                       // 400/413 → 直接拆分重试
        // 超时：服务端很可能已经生成（并计费）了大半，原样重发整批等于再付一遍；直接拆小重试
        if (err.name === 'TimeoutError' && pending.length > 1 && depth < MAX_SPLIT_DEPTH) break;
        // 429 的等待由共享限流器的全局冷却承担；这里不消耗普通重试次数
        if (err.status === 429 && rateLimited < RATE_LIMIT_EXTRA_RETRIES) { rateLimited++; attempt--; continue; }
        if (attempt >= maxRetries) break;
        const wait = err.retryAfterMs != null ? err.retryAfterMs : U.backoff(attempt);
        this.log('重试 ' + (attempt + 1) + '/' + maxRetries + '（' + U.describeError(err) + '），等待 ' + wait + 'ms');
        try { await U.sleep(wait, this.signal); } catch (e) { return; }
      }
    }

    pending = pending.filter(notDone);
    if (this.stopped || !pending.length) return;

    // 二分拆分：只对「内容相关」的失败有意义（格式错误 / 缺片段 / 异常复读 / 上下文超限 / 内容审核 / 超时）；
    // 限流、网络、服务端 5xx 拆分只会成倍放大请求量。
    const splittable = !lastErr || lastErr.malformed || lastErr.split || lastErr.name === 'TimeoutError' ||
      (!lastErr.status && !lastErr.network);
    if (splittable && pending.length > 1 && depth < MAX_SPLIT_DEPTH) {
      const mid = Math.ceil(pending.length / 2);
      const beforeOk = this.stats.done - this.stats.failed;
      await this.translateBatch(pending.slice(0, mid), depth + 1, antiRepeat);
      // 防止系统性 400（所有段均失败）拆分出 O(N) 请求风暴：至少 4 段的左半批一条未成则不再继续拆分右半批
      if (mid >= 4 && this.stats.done - this.stats.failed === beforeOk) {
        for (let i = mid; i < pending.length; i++) this.pushFailed(pending[i], lastErr);
        return;
      }
      await this.translateBatch(pending.slice(mid), depth + 1, antiRepeat);
      return;
    }

    for (let i = 0; i < pending.length; i++) this.pushFailed(pending[i], lastErr);
  };

  /* 每个请求内部从 1 重新编号：任务级流水号在长页面上会涨到 4~5 位，每段都白白多花 token */
  function notDone(it) { return !it.done; }

  Engine.prototype.callOnce = async function (batch, antiRepeat) {
    const items = [];
    for (let i = 0; i < batch.length; i++) items.push({ id: i + 1, text: batch[i].sourceProtected });
    const user = NS.prompt.buildUser(items);
    const system = await this.systemFor(batch);
    await this.limiter.acquire(this.signal);
    let raw;
    const meta = {};
    const self = this;
    // 流式：出现新的一行「N|」说明它之前的段落已经写完，立即落地；最后一段等响应结束再定
    let cut = 0;
    const lineStart = /\n\s*\d+\s*\|/g;
    const onPartial = function (text) {
      if (self.stopped) return;
      lineStart.lastIndex = cut ? cut + 1 : 0;
      let last = -1;
      let m;
      while ((m = lineStart.exec(text)) !== null) last = m.index;
      if (last <= cut) return;
      cut = last;
      NS.prompt.parse(text.slice(0, last)).forEach(function (v, id) {
        const it = batch[id - 1];
        if (it && v) self.pushResult(it, v);
      });
    };
    const req = {
      system: system,
      user: user,
      maxTokens: NS.providers.estimateMaxTokens(user),
      onPartial: onPartial
    };
    if (antiRepeat) {
      req.frequencyPenalty = 0.5;
      req.temperature = Math.min(0.6, Math.max((Number(this.settings.temperature) || 0.2) + 0.15, 0.35));
    }
    try {
      this.stats.requests++;
      raw = await NS.providers.call(this.settings, req, this.signal, meta);
      this.limiter.onSuccess();
    } catch (err) {
      if (err && err.status === 429) this.limiter.onRateLimit(err.retryAfterMs);
      throw err;
    } finally {
      this.limiter.release();
      if (meta.usage) this.addUsage(meta.usage);       // 即使随后判定失败，这些 token 也已计费
    }
    const parsed = NS.prompt.parse(raw);
    const out = new Map();
    for (let i = 0; i < batch.length; i++) {
      if (parsed.has(i + 1)) out.set(batch[i].ref, parsed.get(i + 1));
    }
    return out;
  };

  Engine.prototype.addUsage = function (u) {
    const t = this.stats.usage;
    t.input += u.input || 0;
    t.output += u.output || 0;
    t.cached += u.cached || 0;
    try { this.onUsage(u); } catch (e) {}
  };

  /* ---------------- 结果落地 ---------------- */
  Engine.prototype.pushResult = function (item, raw) {
    if (item.done) return 'ok';
    // 先补全模型遗漏的占位符，再一次性还原为原始 URL / 邮箱 / 变量，避免每个链接被重复追加一遍
    let text = U.ensureTokensPreserved(item.sourceProtected, raw, item.tokens);
    text = U.restoreTokens(text, item.tokens).trim();
    if (!text) return 'empty';
    // 复读机防护：异常多次复读的译文绝不渲染、绝不写入缓存，交由上层重试/拆分
    if (U.isRepetitiveTranslation && U.isRepetitiveTranslation(item.entry.text, text)) return 'repetitive';
    item.done = true;
    item.entry.state = 'done';
    item.entry.result = text;
    const out = [];
    for (let i = 0; i < item.ids.length; i++) out.push([item.ids[i], text]);
    if (this.settings.useCache) {
      this.cache.setMany([[item.entry.cacheKey, text]]);
      this.cache.scheduleFlush();
    }
    this.stats.done += out.length;
    this.onResults(out);
    this.onProgress(this.stats);
    return 'ok';
  };

  Engine.prototype.pushFailed = function (item, err) {
    if (item.done) return;
    item.done = true;
    item.entry.state = 'failed';
    this.stats.failed += item.ids.length;
    this.stats.done += item.ids.length;
    for (let i = 0; i < item.ids.length; i++) this.failedIds.push(item.ids[i]);
    this.lastError = err || this.lastError;
    this.log('翻译失败：' + U.describeError(err) + '｜原文：' + U.truncate(item.entry.text, 60));
    this.onProgress(this.stats);
  };

  NS.Engine = Engine;
})();
