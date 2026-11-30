#!/usr/bin/env node
/*
 * 真实网站审计缺陷回归端到端测试（零依赖，Node 18+）：
 * 锁定 75 站全链路审计中发现的 8 类「重复译文 / 漏翻 / 误撤 / 不可见」根因：
 *   1. 700ms 窗口内多层嵌套祖先与后代同时变更（YouTube / IMDb / Apple Dev / Bluesky / StackExchange）-> 严格 1 份译文
 *   2. 页面框架 cloneNode(true) 复制已翻译节点 -> 无重复叠加且 restore 清零
 *   3. 语言跳过元素被 SPA 复用替换成英文（"正在加载中..." -> 英文正文）-> 自动补翻
 *   4. URL / 邮箱 / 模板变量保护 -> 译文里严格只出现 1 次
 *   5. flex 链接含缩进空白 <svg> + <span>（NPR）-> 译文落入 <span> 且可见，不落入 <svg>
 *   6. 限高折叠长预览（Goodreads max-height:160px >3500 字 & Coursera inline-block height:78px）-> 移出预览不误撤；
 *      关闭态手风琴（height:0，Shoelace）-> 不向外部泄漏可见译文
 *   7. 高汉字密度日文新闻标题（NHK）-> 不被 CLD3 误判为中文跳过
 *   8. 自动翻译下的慢水合 SPA 与中文路由软导航到英文路由 -> 自动补翻；静态中文页仍保持零请求零提示
 *
 * 用法：node tools/e2e-regression.mjs   （CHROME_PATH 可指定浏览器）
 * 退出码：0 全部通过；1 断言失败；2 未找到浏览器。
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { freePort, waitFor, httpJson, launchBrowser, killTree, spawnMockServer } from './lib/cdp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const log = (...a) => console.log('[regression]', ...a);
const checks = [];
const check = (name, ok, detail) => checks.push({ name, ok: !!ok, detail: detail == null ? '' : String(detail) });

const LONG_PARA = Array.from({ length: 38 }, (_, i) =>
  `Chapter ${i + 1} explores historical trade routes, scientific breakthroughs, and personal memoirs across region ${i + 10}.`
).join(' ');
const COURSERA_PARA = Array.from({ length: 14 }, (_, i) =>
  `Module ${i + 1} teaches distributed storage design, latency profiling, fault tolerance, and production testing topic ${i + 100}.`
).join(' ');

const PAGES = {
  '/dup-and-dynamic': {
    body: '<!doctype html><html><body>' +
      '<main id="app">' +
      '  <p id="initial">Initial visible English paragraph for baseline translation.</p>' +
      '  <div id="recycle">正在加载最新的文章内容，请稍候片刻即可查看详情。</div>' +
      '  <p id="tokens">Visit https://example.com/guide or contact support@example.com with token {session_id} now.</p>' +
      '  <a id="npr-link" href="#shop" style="display:flex;align-items:center;gap:6px;width:240px">' +
      '    <svg width="16" height="16" viewBox="0 0 16 16">\n        \n        \n        \n      <circle cx="8" cy="8" r="6"></circle>\n    </svg>' +
      '    <span id="npr-label">NPR Shop Merchandise Store</span>' +
      '  </a>' +
      '  <aside><gu-island><div><p id="island-p1">First paragraph inside a light-DOM custom island element.</p><p id="island-p2">Second paragraph inside the same light-DOM custom island element.</p></div></gu-island></aside>' +
      '  <div id="feed"></div>' +
      '  <div id="clone-host"></div>' +
      '</main></body></html>'
  },
  '/clipped-and-accordion': {
    body: '<!doctype html><html><body style="width:720px;margin:20px">' +
      '<section id="goodreads">' +
      '  <div id="gr-box" style="max-height:160px;overflow:hidden;font-size:16px;line-height:24px">' +
      '    <p id="gr-p">' + LONG_PARA + '</p>' +
      '  </div>' +
      '</section>' +
      '<section id="coursera" style="margin-top:24px">' +
      '  <div id="cs-box" style="display:inline-block;height:78px;overflow:hidden;width:640px;font-size:15px;line-height:22px">' +
      '    <p id="cs-p">' + COURSERA_PARA + '</p>' +
      '  </div>' +
      '</section>' +
      '<section id="shoelace" style="margin-top:24px">' +
      '  <div id="sl-closed" style="height:0px;overflow:hidden;font-size:15px;line-height:22px">' +
      '    <p id="sl-p">This accordion body is collapsed at height zero and must never leak outside its container.</p>' +
      '  </div>' +
      '  <div id="sl-group">' +
      '    <x-sl-details id="sl-shadow-closed" style="display:block">Hidden slotted accordion text inside closed Shoelace details component.</x-sl-details>' +
      '  </div>' +
      '</section>' +
      '<script>' +
      'const sd=document.getElementById("sl-shadow-closed").attachShadow({mode:"open"});' +
      'sd.innerHTML="<div style=\\"height:36px\\">Accordion Header Title</div><div id=\\"body\\" style=\\"height:0px;overflow:hidden\\"><slot></slot></div>";' +
      '</script>' +
      '</body></html>'
  },
  '/nhk-jp': {
    body: '<!doctype html><html><body>' +
      '<h1>定数削減法案 衆院特別委で可決 自民・維新・国民が賛成</h1>' +
      '<p id="jp1">政府与党は来週の本会議での採決を目指しており、野党側との協議が続いています。</p>' +
      '<p id="jp2">首相官邸 経済対策会議で新方針を決定 物価高対策が柱</p>' +
      '</body></html>'
  },
  '/spa-hydrate': {
    body: '<!doctype html><html><body><div id="root"></div>' +
      '<script>setTimeout(() => { document.getElementById("root").innerHTML = "<main><h1>Hydrated SPA Title</h1><p>This single page application rendered its content after a network delay.</p></main>"; }, 900);</script>' +
      '</body></html>'
  },
  '/spa-nav': {
    body: '<!doctype html><html><body><main id="view">' +
      '<h1>中文首页标题</h1>' +
      '<p>这是一段足够长的中文欢迎页面内容，用来模拟单页应用初始停留在中文路由上的常见场景。</p>' +
      '<p>随后用户点击站内导航链接，应用通过单页软路由切换到英文技术文档页面。</p>' +
      '</main></body></html>'
  },
  '/zh-static': {
    body: '<!doctype html><html><body><main>' +
      '<h1>静态中文新闻页面</h1>' +
      '<p>这是一篇完全由简体中文撰写的静态网页正文内容，用来确认自动翻译开启时不会发出任何翻译请求或弹出任何提示。</p>' +
      '<p>页面打开后不发生路由变化，应当始终保持空闲状态并且不向后台发起接口调用。</p>' +
      '</main></body></html>'
  }
};

async function main() {
  const mockPort = await freePort();
  const sitePort = await freePort();
  const MOCK = 'http://127.0.0.1:' + mockPort;
  const SITE = 'http://127.0.0.1:' + sitePort;
  let mock = null, browser = null;

  const srv = http.createServer((req, res) => {
    const pathname = String(req.url || '').split('?')[0];
    const p = PAGES[pathname];
    if (!p) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(p.body);
  });
  await new Promise((r) => srv.listen(sitePort, '127.0.0.1', r));

  try {
    mock = spawnMockServer({ root: ROOT, port: mockPort, pseudoZh: true });
    await waitFor('mock 服务就绪', async () => { await httpJson(MOCK + '/__stats'); return true; }, 15000, 150);
    browser = await launchBrowser({
      profileDir: fs.mkdtempSync(path.join(os.tmpdir(), 'wpt-reg-')),
      args: ['--window-size=1280,900']
    });
    const { cdp } = browser;
    const extId = (await cdp.send('Extensions.loadUnpacked', { path: ROOT })).id;
    const opt = await cdp.send('Target.createTarget', { url: 'chrome-extension://' + extId + '/src/options/options.html' });
    const optS = (await cdp.send('Target.attachToTarget', { targetId: opt.targetId, flatten: true })).sessionId;
    await cdp.send('Runtime.enable', {}, optS);
    await waitFor('设置页就绪', async () => (await cdp.evalIn(optS, 'document.readyState')) === 'complete', 15000);

    async function setSettings(patch) {
      const base = {
        provider: 'openai', baseUrl: MOCK + '/v1', apiKey: '', model: 'mock', targetLang: 'zh-CN',
        displayMode: 'bilingual', concurrency: 4, streaming: true, animations: false,
        autoTranslate: false, siteRules: {}, useCache: false
      };
      await cdp.evalIn(optS, '(async () => { await chrome.storage.local.set({ "wpt.settings.v1": ' + JSON.stringify(Object.assign(base, patch || {})) + ' }); return true; })()');
    }

    async function openAndTranslate(route) {
      const url = SITE + route;
      const t = await cdp.send('Target.createTarget', { url });
      const s = (await cdp.send('Target.attachToTarget', { targetId: t.targetId, flatten: true })).sessionId;
      await cdp.send('Runtime.enable', {}, s);
      await waitFor('页面加载 ' + route, async () => (await cdp.evalIn(s, 'location.href.indexOf(' + JSON.stringify(route) + ') >= 0 && document.readyState === "complete"')), 15000);
      await delay(250);
      const tabId = await cdp.evalIn(optS, '(async () => (await chrome.tabs.query({ url: ' + JSON.stringify(url) + ' }))[0]?.id)()');
      await cdp.evalIn(optS, '(async () => chrome.runtime.sendMessage({ type: "wpt:inject", tabId: ' + tabId + ', toggle: true }))()');
      const st = await waitFor('翻译完成 ' + route, async () => {
        const x = await cdp.evalIn(optS, '(async () => { try { return await chrome.tabs.sendMessage(' + tabId + ', { type: "wpt:state" }, { frameId: 0 }); } catch (e) { return null; } })()');
        return x && (x.status === 'done' || x.status === 'error') ? x : null;
      }, 20000, 250);
      return { targetId: t.targetId, s, tabId, st };
    }

    await setSettings();

    // 1~5. 嵌套多层同时变更、cloneNode、复用占位符、URL 令牌唯一、SVG 空白跳过
    {
      const p = await openAndTranslate('/dup-and-dynamic');

      // 4. URL/邮箱/变量只出现一次
      const tokRes = await cdp.evalIn(p.s, `(() => {
        const t = document.querySelector('#tokens .wpt-translation');
        const s = t ? t.textContent : '';
        return {
          text: s,
          url: s.split('https://example.com/guide').length - 1,
          mail: s.split('support@example.com').length - 1,
          v: s.split('{session_id}').length - 1
        };
      })()`);
      check('URL / 邮箱 / 模板变量经流式引擎翻译后各只出现一次',
        tokRes.url === 1 && tokRes.mail === 1 && tokRes.v === 1, JSON.stringify(tokRes));

      // 5. NPR SVG 空白回归
      const nprRes = await cdp.evalIn(p.s, `(() => {
        const inSvg = document.querySelectorAll('#npr-link svg .wpt-translation').length;
        const inLabel = document.querySelector('#npr-label .wpt-translation');
        const r = inLabel ? inLabel.getBoundingClientRect().toJSON() : null;
        return { inSvg, hasLabel: !!inLabel, w: r ? Math.round(r.width) : 0, h: r ? Math.round(r.height) : 0 };
      })()`);
      check('flex 链接含缩进空白 <svg>：译文落入 <span> 且可见，绝不插进 <svg>',
        nprRes.inSvg === 0 && nprRes.hasLabel && nprRes.w > 0 && nprRes.h > 0, JSON.stringify(nprRes));

      // 5b. 无 Shadow DOM 的默认行内自定义元素容器（<gu-island> / <astro-island>）
      const islandRes = await cdp.evalIn(p.s, `({
        p1: document.querySelectorAll('#island-p1 .wpt-translation').length,
        p2: document.querySelectorAll('#island-p2 .wpt-translation').length
      })`);
      check('无 Shadow DOM 的自定义元素容器（<gu-island>）内部块级段落逐段正常翻译',
        islandRes.p1 === 1 && islandRes.p2 === 1, JSON.stringify(islandRes));

      // 1. 同一 700ms 窗口内多层嵌套祖先 + 后代同时变更（复现 YouTube/IMDb/Apple Dev/Bluesky 重复渲染）
      await cdp.evalIn(p.s, `(() => {
        const feed = document.getElementById('feed');
        const sec = document.createElement('section');
        const wrap = document.createElement('div');
        const card = document.createElement('article');
        const p1 = document.createElement('p'); p1.id = 'nested-p1'; p1.textContent = 'First nested dynamic comment loaded via hydration.';
        const p2 = document.createElement('p'); p2.id = 'nested-p2'; p2.textContent = 'Second nested dynamic comment loaded via hydration.';
        card.appendChild(p1); card.appendChild(p2);
        wrap.appendChild(card); sec.appendChild(wrap);
        feed.appendChild(sec);
        // 在同一批次 700ms 内分别对祖先和后代继续制造变更，使 dirtyRoots 收到多重嵌套节点
        setTimeout(() => {
          sec.appendChild(document.createElement('span'));
          wrap.appendChild(document.createElement('span'));
          card.appendChild(document.createElement('span'));
          p1.appendChild(document.createTextNode(' '));
          p2.appendChild(document.createTextNode(' '));
        }, 50);
        return true;
      })()`);
      await waitFor('嵌套动态节点翻译落地', async () => cdp.evalIn(p.s, '!!document.querySelector("#nested-p1 .wpt-translation") && !!document.querySelector("#nested-p2 .wpt-translation")'), 15000, 250);
      await delay(900);
      const nestedRes = await cdp.evalIn(p.s, `({
        p1: document.querySelectorAll('#nested-p1 .wpt-translation').length,
        p2: document.querySelectorAll('#nested-p2 .wpt-translation').length,
        feedTotal: document.querySelectorAll('#feed .wpt-translation').length
      })`);
      check('700ms 窗口内多层嵌套变更：每个段落严格只有 1 份译文（0 重复）',
        nestedRes.p1 === 1 && nestedRes.p2 === 1 && nestedRes.feedTotal === 2, JSON.stringify(nestedRes));

      // 3. 此前因中文被跳过的占位元素被 SPA 原地改写为英文
      await cdp.evalIn(p.s, 'document.getElementById("recycle").textContent = "Newly loaded English article replacing Chinese placeholder text."; true');
      const recOk = await waitFor('复用元素补翻', async () => cdp.evalIn(p.s, 'document.querySelectorAll("#recycle .wpt-translation").length === 1'), 15000, 250).catch(() => false);
      check('语言跳过的元素被 SPA 原地改写为英文后正常补翻', recOk);

      // 2. 框架 cloneNode(true) 复制已翻译节点后，无多余重复且 restore 清零
      await cdp.evalIn(p.s, `(() => {
        const clone = document.getElementById('initial').cloneNode(true);
        clone.id = 'initial-clone';
        document.getElementById('clone-host').appendChild(clone);
        return true;
      })()`);
      await delay(1200);
      const cloneBefore = await cdp.evalIn(p.s, 'document.querySelectorAll("#initial-clone .wpt-translation").length');
      await cdp.evalIn(optS, '(async () => chrome.tabs.sendMessage(' + p.tabId + ', { type: "wpt:restore" }, { frameId: 0 }))()');
      await delay(400);
      const leftAfterRestore = await cdp.evalIn(p.s, 'document.querySelectorAll(".wpt-translation, wpt-t").length');
      check('cloneNode(true) 后不叠加双份译文且 restore 彻底清零',
        cloneBefore === 1 && leftAfterRestore === 0, JSON.stringify({ cloneBefore, leftAfterRestore }));

      await cdp.send('Target.closeTarget', { targetId: p.targetId });
    }

    // 6. Goodreads / Coursera 限高长预览 & Shoelace 关闭态手风琴
    {
      const p = await openAndTranslate('/clipped-and-accordion');
      await delay(600);
      const r = await cdp.evalIn(p.s, `(() => {
        const gr = document.querySelector('#goodreads .wpt-translation');
        const cs = document.querySelector('#coursera .wpt-translation');
        const slOutside = document.querySelector('#sl-closed + .wpt-translation');
        const slShadowLeaked = document.querySelectorAll('#sl-group .wpt-translation').length;
        const slHeaderTranslated = !!document.getElementById('sl-shadow-closed').shadowRoot.querySelector('.wpt-translation');
        const vis = (el) => { if (!el) return false; const b = el.getBoundingClientRect(); return b.width > 20 && b.height > 12; };
        return {
          grVisible: vis(gr),
          grAfter: gr ? gr.previousElementSibling === document.getElementById('gr-box') : false,
          csVisible: vis(cs),
          csAfter: cs ? cs.previousElementSibling === document.getElementById('cs-box') : false,
          slLeaked: !!slOutside,
          slShadowLeaked,
          slHeaderTranslated
        };
      })()`);
      check('Goodreads / Coursera 限高折叠长预览正常移出显示（不误撤），Shoelace 关闭态手风琴（含影子 slot）不外泄',
        r.grVisible && r.grAfter && r.csVisible && r.csAfter && !r.slLeaked && r.slShadowLeaked === 0 && r.slHeaderTranslated, JSON.stringify(r));
      await cdp.send('Target.closeTarget', { targetId: p.targetId });
    }

    // 7. NHK 高汉字密度日文标题不被 CLD3 误判为中文跳过
    {
      const p = await openAndTranslate('/nhk-jp');
      const r = await cdp.evalIn(p.s, `({
        h1: document.querySelectorAll('h1 .wpt-translation').length,
        jp1: document.querySelectorAll('#jp1 .wpt-translation').length,
        jp2: document.querySelectorAll('#jp2 .wpt-translation').length
      })`);
      check('NHK 高汉字密度日文新闻标题（含假名）不被误判为中文跳过',
        r.h1 === 1 && r.jp1 === 1 && r.jp2 === 1, JSON.stringify(r));
      await cdp.send('Target.closeTarget', { targetId: p.targetId });
    }

    // 8. 自动翻译：慢水合 SPA & 中文路由软导航到英文路由 & 静态中文页零请求
    {
      await setSettings({ autoTranslate: false, siteRules: { '127.0.0.1': 'always' } });
      await delay(600);

      // 8a. 慢水合 SPA（900ms 后挂载内容）
      const t1 = await cdp.send('Target.createTarget', { url: SITE + '/spa-hydrate' });
      const s1 = (await cdp.send('Target.attachToTarget', { targetId: t1.targetId, flatten: true })).sessionId;
      await cdp.send('Runtime.enable', {}, s1);
      const hydOk = await waitFor('慢水合 SPA 自动翻译', async () => cdp.evalIn(s1, 'document.querySelectorAll("#root .wpt-translation").length >= 2'), 15000, 300).catch(() => false);
      check('自动翻译：首屏为空壳的慢水合 SPA 内容挂载后自动补翻', hydOk);
      await cdp.send('Target.closeTarget', { targetId: t1.targetId });

      // 8b. 中文路由初始跳过 -> SPA pushState 软导航到英文路由自动补翻
      const t2 = await cdp.send('Target.createTarget', { url: SITE + '/spa-nav' });
      const s2 = (await cdp.send('Target.attachToTarget', { targetId: t2.targetId, flatten: true })).sessionId;
      await cdp.send('Runtime.enable', {}, s2);
      await waitFor('SPA 初始页加载', async () => (await cdp.evalIn(s2, 'location.href.indexOf("/spa-nav") >= 0 && document.readyState === "complete"')), 10000);
      await delay(1000);
      const beforeNav = await cdp.evalIn(s2, 'document.querySelectorAll(".wpt-translation").length');
      await cdp.evalIn(s2, `(() => {
        history.pushState({}, '', '/spa-nav/en-article');
        document.getElementById('view').innerHTML = '<h1>English Documentation Route</h1><p>This English documentation page was opened via SPA client-side navigation from a Chinese home page.</p>';
        return true;
      })()`);
      const afterNavOk = await waitFor('SPA 软导航后自动翻译', async () => cdp.evalIn(s2, 'document.querySelectorAll("#view .wpt-translation").length >= 2'), 15000, 300).catch(() => false);
      check('自动翻译：中文页通过 pushState 软导航到英文路由后自动补翻', beforeNav === 0 && afterNavOk, JSON.stringify({ beforeNav, afterNavOk }));
      await cdp.send('Target.closeTarget', { targetId: t2.targetId });

      // 8c. 静态中文页保持零请求、零提示、idle
      const reqBefore = (await httpJson(MOCK + '/__stats')).requests;
      const t3 = await cdp.send('Target.createTarget', { url: SITE + '/zh-static' });
      const s3 = (await cdp.send('Target.attachToTarget', { targetId: t3.targetId, flatten: true })).sessionId;
      await cdp.send('Runtime.enable', {}, s3);
      await waitFor('静态中文页加载', async () => (await cdp.evalIn(s3, 'location.href.indexOf("/zh-static") >= 0 && document.readyState === "complete"')), 10000);
      await delay(1800);
      const reqAfter = (await httpJson(MOCK + '/__stats')).requests;
      const zhUi = await cdp.evalIn(s3, '!!document.querySelector("wpt-ui")');
      const zhTr = await cdp.evalIn(s3, 'document.querySelectorAll(".wpt-translation").length');
      check('自动翻译：静态中文页仍保持零请求、零提示、零译文', reqAfter === reqBefore && !zhUi && zhTr === 0, JSON.stringify({ reqDelta: reqAfter - reqBefore, zhUi, zhTr }));
      await cdp.send('Target.closeTarget', { targetId: t3.targetId });
    }
  } catch (e) {
    check('回归测试抛出异常', false, e && e.message);
  } finally {
    if (browser) {
      try { browser.cdp.proc.stdio[3].end(); } catch (e) {}
      killTree(browser.proc);
      try { fs.rmSync(browser.profileDir, { recursive: true, force: true }); } catch (e) {}
    }
    if (mock) killTree(mock);
    srv.close();
  }

  for (const c of checks) console.log((c.ok ? '  ok  ' : ' FAIL ') + c.name + (c.detail ? '  -> ' + c.detail : ''));
  const failed = checks.filter((c) => !c.ok).length;
  if (failed) { console.error('[regression] ' + failed + '/' + checks.length + ' 项断言失败'); return 1; }
  log('全部通过：' + checks.length + ' 项断言');
  return 0;
}

main().then((code) => process.exit(code), (e) => { console.error(e); process.exit(e && e.code === 'NO_BROWSER' ? 2 : 1); });
