# 好用程度指标体系

每一轮优化都对照这份指标：先跑评测拿数字，改完再跑，**数字变好才留下改动**。

## 评测工具

| 命令 | 测什么 | 说明 |
|---|---|---|
| `npm run eval:coverage` | 抽取覆盖率（50 个真实网站） | 无头 Chrome 打开 `tools/eval/sites.json` 的站点，对比「用户可见的应翻文本」与抽取器产出，按原因归类漏抽；同时把各站单元落盘到 `.cache/eval/texts/` |
| `npm run eval:cost` | token 放大系数 / 批量构成 | 把上一步的真实网页单元送进真实 `Engine` 离线重放；`--set batchItems=48` 可做参数对比 |
| `DEEPSEEK_API_KEY=… npm run eval:cost -- --real --only wikipedia,mdn` | 真实 token、缓存命中、首条/整页耗时、段等待 P50/P90 | 每站最多 400 段，控制花费 |
| `DEEPSEEK_API_KEY=… npm run eval:quality` | 翻译质量 | 12 站按步长抽 220 段经真实 Engine 翻译；自动检查未翻译 / 数字链接丢失 / 协议残留 / 错位嫌疑，再由 `deepseek-v4-pro` 抽 100 段打 1–5 分（一次约 0.02 元） |
| `DEEPSEEK_API_KEY=… npm run eval:terms [-- --glossary]` | 同页术语一致性 | 6 个文档类网站各挑 6 个反复出现的术语，经真实 Engine 翻译后由模型逐处指出译法，统计每个术语的不同译法；`--glossary` 开启本页术语表对比（一次约 0.01 元） |
| `npm run eval:layout` | 版面与打扰 | 真实加载扩展翻译真实网站首屏（mock 伪中文，长度接近真实译文、无需密钥），检查被截 / 溢出压字 / 被遮挡 / 持续存在的新增横向滚动、撤掉与不可见的译文数、完成提示停留时长；截图存 `.cache/eval/shots/`；`--inspect 文件.js` 可在翻译后的页面里执行调试表达式 |
| `npm run eval:audit` | 大规模全链路缺陷审计（75 个真实网站） | 并行多无头 Chrome 加载真实扩展（`tools/eval/sites.json` + `sites-extended.json`），执行「首屏流式翻译 → 分段滚动 4 屏 → 5 类重复译文 / 实际渲染覆盖率 / 不可见译文 / 误撤检测 → `wpt:restore` 残留清零校验」 |

真实网站会变化、偶尔会被反爬拦截（结果标为「疑似被拦截」，不计入汇总）。比较两次结果以**同一批站点的中位数**为准。

## 指标与目标

### 1. 抽取覆盖率
| 指标 | 定义 | 目标 | 当前 |
|---|---|---|---|
| 正文召回（中位数） | 块级文本 ≥ 40 视觉长度的可见文本被抽成单元的比例 | ≥ 98% | **100%** |
| 正文召回 < 90% 的站点数 | | 0 | **0**（修复前 7） |
| 全文召回（中位数） | 含导航、按钮等全部可见文本（不含仅屏幕阅读器可见的文字） | ≥ 97% | **98.4%**（第 1 轮 94.3%；第 5 轮 97.1%；第 8 轮 98.4%） |
| 单次抽取主线程耗时 | `collect()` | ≤ 50 ms | 中位 15 ms / 最大 50 ms（Reddit，影子树较多） |
| 属性文本覆盖 | placeholder / alt / title / aria-label | 待定 | 0（未实现） |

### 2. token 消耗
| 指标 | 定义 | 目标 | 当前（离线估算） |
|---|---|---|---|
| 放大系数 | 输入 token ÷ 去重后原文 token | ≤ 1.3 | **1.46**（合并口径，基线 2.1）；开启本页术语表（默认关）离线估算输入 +5.8%（44 站） |
| 系统提示词占输入比例 | | ≤ 15% | 34%（基线 45%） |
| 每请求平均段数 | | ≥ 40 | 33（基线 16；短页面段数本身不足） |
| 前缀缓存命中率 | DeepSeek `prompt_cache_hit_tokens` ÷ 输入 | — | 0%：当前约 210 token 的系统提示词实测不命中。加长提示词（补示例）也不划算：352 token 命中 128、468 token 命中 256，按缓存价 1/10 折算计费量 237 → 237 → 238，没有节省。此项改为靠「减少请求数」 |
| 重试浪费率 / 失败段数 | 因格式错误 / 超时重发的 token 占比 | ≤ 3% / 0 | 真实 6 站 0 失败（开启思考时 420 段失败） |

### 3. 速度
| 指标 | 目标 | 当前 |
|---|---|---|
| 首屏第一段译文出现 | P50 ≤ 1.5 s | API 首条结果约 0.6 s（流式；不含页面抽取与渲染） |
| 段等待（整页全部段落，按需翻译时只会更短） | P50 ≤ 3 s | **P50 2.6 s / P90 4.4 s**（流式；非流式 4.4 s / 5.6 s） |
| 中等文章整页完成 | ≤ 15 s | 需真实模式测 |

### 4. 翻译质量
| 指标 | 目标 | 当前（deepseek-flash，12 站 220 段） |
|---|---|---|
| 强模型评分（deepseek-v4-pro 抽 100 段，1–5） | ≥ 4.3 | **4.93**（96 段 5 分；修复行内代码丢失后 Python 文档 / MDN 50 段全 5 分） |
| 译文错位（译文对应的是别的段） | 0 | **0** |
| 失败段 / 协议残留（`N\|`、`<br>`、⟦n⟧） | 0 | **0 / 0** |
| 数字 / 链接丢失 | 0 | 0（自动检查命中的 2 处是「100,000 → 十万」「30 → 三十」，属正常意译） |
| 同页术语一致（按出现次数，与多数译法相同的比例） | ≥ 95% | **93.8%**（基线 90.7%）。剩下的不一致逐条看过都是随上下文合理变化（example 译「例如 / 示例」、count 是变量名、Element 是 API 类名、Internet Explorer）；真正的术语混用（shadow host 时而「影子宿主」时而英文、React 的 state 时而「状态」时而 state）开启本页术语表后为 0；术语表拖慢首屏之后的内容约 2 s，默认关 |

### 5. 美观与不破坏页面
| 指标 | 目标 | 当前 |
|---|---|---|
| 首屏译文出问题的比例（被截 / 溢出压字 / 被遮挡） | ≤ 2% | **0.9–1.9%**（三次全量；首次测量 11%） |
| 放不下而撤掉的译文 | 越少越好，且不丢信息 | 主要是横向导航条里的短标签；撤掉的译文改挂在原文的悬停提示上 |
| 翻译后新增横向滚动条的站点（提示消失后仍在） | 0 | **0**（原 1：Microsoft Learn） |
| 还原后 DOM 与翻译前一致 | 100% | e2e 覆盖 |

评测集截图人工过目：`.cache/eval/shots/`。

### 6. 易用性
| 指标 | 目标 | 当前 |
|---|---|---|
| 安装到翻出第一页 | ≤ 3 步 | 2 步：安装后自动打开设置页 → 填密钥（默认 DeepSeek + deepseek-flash）→ 快捷键翻译 |
| 常见错误有中文指引 | 100% | 密钥错（401/403）、余额不足（402）、模型名写错（DeepSeek 400 / OpenAI 404，直接转告可用模型名）、参数错（422）、限流（429）、服务繁忙（503）、超时、断网均有一句中文说明；需要改设置的错误提示里带「去设置」按钮 |
| 错误不白白重试 | 致命错误只请求 1 次 | 余额不足、模型名写错此前分别被当成普通失败 / 「上下文过长」反复拆分重试，现在立即停止 |

### 7. 简洁性 / 无感
| 指标 | 定义 | 目标 | 当前 |
|---|---|---|---|
| 触发成本 | 翻译一页所需操作 | 快捷键 1 次；常用站点自动翻译 0 次 | 1 / 0（已支持） |
| 默认可见设置项 | 设置页不展开「高级」时能看到的输入项 | ≤ 8 | **6**（基线 24）；弹出面板只留目标语言、显示方式、本站自动翻译（并发数移回设置页「性能与可靠性」） |
| 页面打扰 | 正常翻译时出现的弹窗 / 提示；完成提示停留时间 | 0 个弹窗；完成后 ≤ 2 s 消失 | 0 个弹窗；**1.9 s**（含淡出，原 3.5 s） |
| 无效消耗 | 已是中文的页面触发自动翻译时的 API 请求 | 0 | **0**（e2e 覆盖；不弹提示） |
| 页面卡顿 | 插件造成的主线程长任务（> 50 ms） | 0 | 37 站共 1 次（Reddit 首次抽取 50.4 ms）；单次渲染最长 26 ms、裁切复查 17 ms（`eval:layout` 汇总的 `perfMaxMs` / `longTasks`） |

## 基线记录

### 2026-10-17 第 1 轮：`display:contents` 与 MathJax 误伤
- 根因 1：`display:contents` 的元素没有盒子，`checkVisibility()` / `getClientRects()` 恒为不可见，`isVisible()` 把整棵子树当成隐藏。MDN、Next.js 把整个 `<main>` 包在这种元素里；Reddit、BBC、卫报、Substack、Discord 的卡片也是。
- 根因 2：`SKIP_CLASS_RE` 不区分大小写地匹配 `MathJax`，arXiv 摘要 `<blockquote class="abstract mathjax">` 被整块跳过。
- 正文召回：MDN 1.4% → 92.9%，Next.js 0% → 100%，Reddit 0.8% → 99.2%，BBC 19% → 94.2%，卫报 2.2% → 100%，Discord 38% → 100%，arXiv 36.5% → 100%；没有站点变差。

### 2026-10-17 第 2 轮：token、速度、Shadow DOM、设置页
真实 DeepSeek `deepseek-flash`，6 站（Wikipedia、MDN、Reddit、卫报、GitHub、HN）整页：

| 改动 | 输入 token | 输出 token | 总耗时 | 失败段 |
|---|---|---|---|---|
| 基线（默认开启思考、标签协议、24 段 / 2000 字） | 27,942* | 68,010 | 97 s | 420 |
| 关闭思考（`thinking: disabled`） | 38,529 | 24,284 | 36 s | 0 |
| + 行协议 `N\|text` | 33,928 | 19,389 | 36 s | 0 |
| + 批次 64 段 / 5000 字 | 26,462 | 19,661 | 30 s† | 0 |

\* 基线有 420 段失败没有发出完整请求，输入 token 偏低，不可直接比较。† 该次并发为 6；默认并发保持 4。
合计：**输出 token −71%、总耗时 −63%（默认并发 4 下 97 s → 约 36 s）、失败 420 → 0**；按全部完成的口径，输入 token 再 −31%。

- DeepSeek 官方已只剩 `deepseek-flash` / `deepseek-v4-pro`，`deepseek-chat` 是 flash 的别名，同样默认思考。
- DeepSeek 前缀缓存对 ≤ 280 token 的系统提示词不命中，系统提示词每次全额计费 → 用更大的批次减少请求数。
- Shadow DOM：Trailhead 全文召回 68.3% → 98.8%、正文 90.7% → 100%；GitHub 93% → 98.6%；`shadow-dom` 损失 1.1% → 0.3%。
- 设置页默认可见输入项 24 → 6；新装默认 DeepSeek + `deepseek-flash`，安装后只需「填密钥 → 翻译」两步。

### 2026-10-17 第 3 轮：流式、版面、不打扰
- **流式输出**（DeepSeek / OpenAI / OpenRouter）：出现新的一行 `N|` 即确认上一段完成并落地。真实 6 站段等待 P50 4.4 s → 2.6 s（−41%），P90 5.6 s → 4.4 s，首段约 0.6 s；token 不变、0 失败。
- **仅屏幕阅读器可见的文字不再翻译**（`.sr-only`、跳转链接、图标按钮的隐藏标签）：此前会作为可见兄弟节点冒出零散译文（如维基百科 ☰ 下方）；同口径站点送翻单元 −6%。评测基准同步修正（这些字此前被误算为应翻文本）。
- **放不下的译文兜底**：渲染后（入场动画结束后）检查块级译文是否超出定高祖先——被截（overflow 非 visible）或溢出压住后面的内容（visible）——改为行内追加在原文之后；仍放不下则撤掉，不留半截碎片。
- **横向导航条里的短标签一律行内**，与原文不在同一行（被挤到下一行、或被下拉层挤到上方）就撤掉。
- **完成提示**停留 3.2 s → 1.6 s（还原随时可用快捷键 / 弹出面板）。
- 版面评测首屏问题率 11% → **2.4%**（Spiegel 导航 18 → 0、BBC 14 → 1、Microsoft Learn 6 → 0）。

### 2026-10-18 第 4 轮：放不下的译文有去处、Web Components、细节保真
- **限高的长段落预览**（Reddit 信息流摘要、line-clamp 卡片）：译文放到定高容器之后，并截成与原文露出部分相同的行数，不再撤掉。
- **行内译文撑破定高标题**（lit.dev、Discord 文档的 h1/h2）：移到标题之后单独成行；链接、按钮里的撤掉。运行时复查扩展到全部译文。
- **撤掉的译文改挂悬停提示**（`title`）：横向导航条里放不下的短标签（Spiegel、MDN）不占位置，悬停仍可看到；还原时一并摘掉。
- **影子宿主里追加的译文进入同一个具名 slot**：Reddit 帖子摘要的译文此前在 DOM 里但不显示。
- **块之间的短文字（徽章）、行内块里的短标签（下拉按钮）**：译文与原文同一行，不再单独掉到下一行。
- **瀑布流布局**（Microsoft Learn）：译文撑高后出现横向滚动 → 补发 `resize` 让页面自己重排，横向滚动站点 1 → 0。
- **源码换行**：`white-space: normal` 下源码里的换行只是空白，此前被当成真换行，译文凭空多出空行（Reddit 侧栏）。
- **误跳过的正文**：讲解 HTML 标签的段落（标签写在 `<code>` 里）被当成序列化 HTML 丢弃 → MDN 正文召回 94.9% → 98.6%、React 97.3% → 100%、BBC 94.4% → 100%；类名含 `highlight` 片段的正文卡片（Reddit `community-highlight-card`）被当成代码高亮 → Reddit 全文召回 92.8% → 98.9%。
- **自动翻译遇到已是中文的整页**：不请求、不弹提示（手动翻译不受影响）。
- 评测：新增「撤掉」「不可见」译文计数（撤得越多问题率越低，必须一起看）；横向滚动只计提示消失后仍存在的。

### 2026-10-18 第 4 轮（续）：翻译质量
- 新增 `tools/eval-quality.mjs`（见上表）。首次测量均分 4.93、错位 0。
- 低分样本暴露抽取问题：**Sphinx 文档（Python 官方文档等）给每个行内代码加 `notranslate`**，抽取器把它当成「不存在」整段丢掉，送翻的是「the operators , , and can be used」，译文同样缺字。现在句中的 `translate="no"` / `notranslate` 行内片段原样保留在句子里；整块只有这类片段时不送翻。

### 2026-10-18 第 5 轮：iframe、页面卡顿
- **iframe 一并翻译**（同源与跨源：Cookie 同意框、嵌入内容）。顶层页面统一指挥：开始 / 还原 / 停止经后台转发给子框架，提示、徽标、状态只由顶层负责；太小（< 200×60，广告位）或几乎没字的框架跳过；页面加载完后才插入的框架（Spiegel 的同意框）在其 load 时补发。无需新增权限。`iframe` 漏抽 0.9% → 0，全文召回中位 96.5% → 97.1%。
- 修复：滚出视口的 iframe 不触发 `requestAnimationFrame`，翻译卡在「分析中」；渲染与裁切复查同样依赖 rAF。改为「下一帧或 100 ms，先到为准」。
- 页面卡顿首次测量：37 站插件主线程单次最长 38–50 ms，长任务（> 50 ms）0–1 次（Reddit 首次抽取）。
- `npm run test:frames`：同源 / 跨源 / 太小 / 晚到的框架、提示只在顶层、整页还原。

### 2026-10-19 第 6 轮：贡献图、短标签、居中错觉、术语统一
- **GitHub 贡献图星期列错位**：绝对定位、bottom 锚定在 11px 高行上的小标签，译文换行后整块向上长出、压住上面几行；正常流的溢出检查只看下边。现在绝对定位的短标签长出锚点格子（任一方向，且去掉译文时并不超出）就改为悬停提示。顺带修了越过浮层后拿不包住浮层的外层容器比高度、把紧贴按钮弹出的菜单项误撤的问题。
- **翻了反而添乱的极短标签不再送翻**：日历刻度（Jan、Mon、Oct 18, 2026、Mon 10:30 AM）与人人认得的界面词（More / Less / Sign in / Show more）。覆盖率基准同口径排除。
- **居中错觉**：继承了 `text-align:center`、宽度由单行原文撑出的块（浮动 / 行内块），原文看着是左对齐，较短的译文却缩到中间；改为左对齐，按钮式胶囊仍居中。
- **字号为 0 的文字不送翻**（Notion 帮助中心卡片标题用图片显示，文字设 `font-size:0`）：此前译文同样看不见、白花 token。
- **本页术语表**（设置页「统一本页术语」，**默认关**）：长页面先用一个小请求定下反复出现的术语怎么译，首批不等，其余批次最多等 2.5 s，并只附上本批出现的术语。真实 6 站术语一致率 90.7% → 93.8%，真正的术语混用 3 → 0。
  - 起初默认开启，用户反馈「翻译慢了很多」。真实复测（维基百科 + MDN）：段等待 P50 2.7 s → 5.1 s、整页 8.0 s → 9.4 s——首屏之后的批次都在等术语表（请求本身约 2 s）。真正混用的术语很少（6 站 3 个），不值得让所有人多等，改为默认关；已存设置迁移为关。
- **评测集 42 → 50 站**：GitHub 个人主页 / Issue 列表、Notion 帮助中心、Tailwind / Stripe 文档、Product Hunt、WordPress 博客、Goodreads。新站点正文召回全部 100%。版面评测不再把「整张卡片可点的空白透明层」（`span.absolute.inset-0`）算作遮挡：它没有文字、底色和边框，肉眼看不见。

### 2026-11-21 第 7 轮：修复「部分网页无法翻译 / 漏翻 / 误撤译文」
- **SPA 外壳与语言标注误杀**：全 `<div>` 结构的现代 SPA 外壳挂 `notranslate` / `translate="no"` 时不再整页跳过；父容器挂界面语言（如 `<div id="app" lang="zh-CN">`）但正文为纯英文等异脚本文字时不再误杀；自动翻译的整页语言检测改为优先采样主内容区并首中尾均衡采样。
- **动态显现与原生 `<dialog>`**：移除 `DIALOG` 硬跳过（关闭态已由 `display:none` 自动过滤，打开的 `<dialog open>` 正常翻译）；记录因暂时不可见跳过的元素并监听 `style / class / hidden / open / aria-hidden / data-state` 与捕获阶段滚动，解决滚动淡入（`opacity:0; overflow:hidden`）、标签页切换、`<details>` 折叠面板展开后不翻译的问题。
- **内部滚动容器（`overflow-y:auto/scroll`）**：`clipBox` 遇到纵向滚动容器即停止向上判裁切，修复聊天 / 文档 / 办公类应用中视口底边段落被误撤的问题；增加捕获阶段 passive 滚动监听，确保内部滚动容器与 `display:contents` 单元的按需翻译可靠触发。
- **更多页面类型**：
  - `text/plain` 纯文本页（如 IETF RFC、raw `.txt`）：自动按空行分段翻译，还原时无损恢复原始 `<pre>`；
  - `application/xhtml+xml`（XHTML）：统一大小写无关的标签判定并用 `createElementNS` 创建节点；
  - Trusted Types CSP：页面内提示栏改为纯 DOM API 构建（零 `innerHTML`）；
  - `<frameset>` / 以 `srcdoc` 或 `about:blank` iframe 为主体的页面：子框架上报翻译数量给顶层，不再误报「未找到可翻译的内容」，快捷键与弹出面板可联动还原；子框架判定兼容 Shadow DOM 与加载中状态；
  - Shadow DOM 补全：支持常规 HTML 容器（`<div>` 等）上的 closed 影子根、递归识别多层默认行内自定义元素、跳过已分配 `<slot>` 的未渲染 fallback，并提高嵌套深度上限（80 → 200）。
- **减少正文误杀**：`SKIP_CLASS_RE` 收紧 `katex` / `hljs` 为完整类名、裸 `.highlight` 仅在确实包着 `<pre>` 或行号且不含正文段落时跳过；`isUiStrip` 收紧为仅跳过页眉 / 导航 / 工具栏内的极短横排标签，不再误杀 flex 标题、侧栏链接与 Issue 标题。
- **大批量单段审核隔离与注入指引**：`MAX_SPLIT_DEPTH` 3 → 7 并纳入 HTTP 451，64 段批次中单段触发审核时精准隔离该段（其余 63 段成功），同时保留系统性 400 止损保护；快捷键注入失败时红色 `!` 角标提醒，并区分 `file://` 本地文件、内置 PDF 预览页与浏览器内部页给出中文指引。
- **实测对比（10 个典型真站）**：`devto` 全文召回 77.7% → **95.6%**、`steam` 90.9% → **99.3%**、`discord-docs` 92.4% → **96.6%**、10 站中位全文召回 **97.9%**、正文召回 **100%**；版面问题率 **1.0%**（0 新增横向滚动、主线程长任务 0 次）；新增 `npm run test:compat` 覆盖全部 8 类特殊页面。

### 2026-11-30 第 8 轮：75 站全链路实测审计——彻底消除「译文多次重复显示」与「漏翻 / 误撤 / 不可见」
新增并行多无头 Chrome 全链路审计工具 `npm run eval:audit`（`tools/eval-audit.mjs`，覆盖 `tools/eval/sites.json` + `sites-extended.json` 共 **75 个真实网站**，流式 SSE + 滚动 4 屏 + 5 类重复检测 + 实际渲染覆盖率 + `wpt:restore` 清零校验）。

- **修复「译文多次重复显示」的 5 类根因**：
  1. **动态增量多层嵌套重复登记（最大根因，基线命中 10+ 热门站）**：`observer.js:scanDelta` 在 700ms 窗口内对嵌套变更的祖先与后代逐一抽取且未跨根去重，导致同一元素被重复登记 2–6 次、连续堆叠多份相同 `<wpt-t>`。现增加 `pruneNestedRoots`、`foundEls` / `foundFullEls`、`hasFullAncestor`、`hasActiveDescendantUnit`（含兄弟插入模式）与 `partialNodesHaveUnit`，并在 `content.js:addUnits` 与 `render-queue.js` 增设元素级去重与孤儿认领；`restore()` 同步兜底清扫框架 `cloneNode` 脱管节点。
  2. **URL / 邮箱 / 变量末尾重复追加（基线命中 8+ 站）**：`engine.js:pushResult` 先调了 `restoreTokens` 再调 `ensureTokensPreserved`，导致每条链接/邮箱都在译文末尾被重复拼接一次；同时收紧 `restoreTokens` 仅对严格 `⟦n⟧` 未命中的索引启用 `[0]`/`(1)` 宽松匹配，避免误把正文引用标号替换成链接。
  3. **LLM 自回归复读循环防护 + 抗复读参数**：`util.js` 新增 `isRepetitiveTranslation`（对比原文自身重复度，识别长/短短语连续复读、分句洪泛与长度膨胀+低 4-gram 多样性）；`engine.js` 在流式 `onPartial`、终态 `pushResult` 与缓存读路径全面拦截，绝不渲染或写入缓存，命中污染缓存时自动丢弃重译，并在重试/拆分时提高 `frequency_penalty: 0.5` 与微调 `temperature`；`providers.js` 在确认支持的 OpenAI 兼容平台（OpenAI / DeepSeek / OpenRouter / SiliconFlow / Moonshot / 本地地址，排除推理模型与 Zhipu / DashScope / Groq）默认附带 `frequency_penalty: 0.2`，遇 400/422 拒绝时自动记忆并回退去掉该参数重试。
  4. **非标准 SSE 中转整段翻倍**：`providers.js:sseReader` 区分增量 `choices[0].delta` 与完整 `choices[0].message`，避免结尾回传完整消息时与增量重复拼接。
  5. **关闭态 Shadow DOM 手风琴译文外泄重复（Shoelace）**：`extract.js` 新增 `isHiddenLightChild`（仅对开放影子宿主校验 `assignedSlot` 及其影子树祖先可见性/高度），`render.js:afterClipPlan` 增加最小高度/露出阈值守卫（`height < 16` 或 `shown < 12` 返回 `null`）。
- **修复「无法识别 / 漏翻 / 误撤 / 不可见」的 6 类根因**：
  1. **限高展开摘要整段误撤（Goodreads 28.6% → 100%、Coursera 44.2% → 100%）**：`render.js:clipBox` 仅跳过纯 `inline`（不再漏判 `display: inline-block; overflow: hidden` 限高容器）；`afterClipPlan` 通过 `sourceVisualLength` 排除 `[data-wpt]` 自身长度并将限高预览上限提高至 10000 视觉长度。
  2. **高汉字密度日文新闻标题误判为中文（NHK 88.6% → 100%）**：`content.js:filterLanguage` 与 `pageIsTarget` 对含假名/谚文文本禁止交由 CLD3 误判为中文，对不含目标书写系统的外文段落直接跳过无效 `detectLanguage` IPC；`pageIsTarget` 改为 `300+300+300` 首中尾采样配 `maxLen = 1000` 并补充扫描开放 `shadowRoot`，解决此前 3600 字采样被截断到前 800 字导致顶部中文导航误杀英文长页的问题。
  3. **无 Shadow DOM 自定义元素容器（Guardian 82.3% → 100%）**：`extract.js:hostOfBlocks` 兼容 `<gu-island>` / `<astro-island>` / `<turbo-frame>` 等默认 `display: inline` 却直接包裹块级子元素的轻 DOM 自定义元素。
  4. **不可见译文（IMDb 23 → 0、NPR 1 → 0）**：`render.js:copyTypography` 在原文 `line-height` 异常塌陷（如 IMDb 演员表 `line-height: 0px`）时回退 `normal`；`dominantChild` / `typographySource` / `insert` 跳过 `<svg>` 等非文本标签并折叠空白，防止译文插进带缩进空白的 `<svg>`。
  5. **语言跳过元素永久黑名单与隐藏上限**：`observer.js` 用 `skippedText`（`WeakMap<Element, string>`）替代对语言跳过元素的永久 `knownEls` 登记，SPA 将 `"加载中..."` 原地替换为英文后可正常补翻；隐藏元素追踪上限提升至 2500 / 3000 并自动清理离屏节点。
  6. **自动翻译慢水合 SPA / 软导航兜底**：`content.js` 新增轻量 `watchAutoLate`（首屏空壳最长 15s 监听水合挂载，中文起始页仅在 URL 经 `pushState`/`popstate`/`hashchange` 变化后复检），同时保持静态中文页零请求、零提示、`idle`。
- **实测对比（75 站全链路审计 + 50 站覆盖率 + 21 站版面守卫）**：
  - **重复译文站点**：基线 **16 / 62 站（586 处重复）** → 修复后 **0 处同父重复 / 相邻重复 / 令牌重复 / 嵌套重复**（`imdb` 204 → 0、`youtube` 148 → 0、`stackexchange` 89 → 0、`bluesky` 70 → 0、`apple-dev` 41 → 0、`coursera` 18 → 0、`github-issues` 4 → 0、`steam` 2 → 0、`shoelace` 2 → 0，以及 `rfc-txt`/`vite-docs`/`rust-book`/`vercel-docs`/`github-pr`/`github-trending` 全部 0；仅译文模式 15 站抽测同样 0 重复、0 不可见、0 残留）；
  - **正文实际渲染覆盖率 < 90% 的站点**：基线 **4 站** → **0 站**（`goodreads` 28.6% → **100%**、`coursera` 44.2% → **100%**、`nhk` 88.6% → **100%**、`guardian` 82.3% → **100%**、`stackoverflow` 0% → **95.5%**，中位正文渲染率 **100%**、中位全文渲染率 **99%**）；
  - **50 站 `eval:coverage`**：有效 42 站正文召回 **100%**（< 90% 站点数 **0**），全文召回中位 **98.4%**（原 97.1%）；
  - **21 站 `eval:layout`**：新增横向滚动 **0**、溢出 **0**、提示中位停留 **1.4 s**；
  - **回归测试**：单元测试 130 → **146** 全通过，新增 `npm run test:regression`（11 项端到端回归断言）与全部 7 个既有端到端套件全通过。

### 2026-12-11 第 9 轮：移除「跳过常见词」与全面优化译文排版
- **彻底移除「不翻译常见词 / 短按钮 / 导航短标签 / 日期」过滤**：
  - 删除 `src/shared/util.js` 中的 `UI_WORD_RE`、`CALENDAR_RE` 与 `isTrivialLabel`（仅在术语候选 `pickTerms` 内保留月份/星期停用词过滤），移除 `src/content/extract.js` 中的 `isUiStrip` 与 `isShortControl`；
  - 更新 `src/shared/prompt.js` 规则 4/5，明确要求模型翻译所有外语词汇（含常见词、按钮、菜单、月份、星期与自然语言日期），仅在已是目标语言或纯专名 / 数字 / 符号 / 代码时原样保留；仍保留代码块、URL、@用户名、#话题、纯数字计数/比分与 `translate="no"` 的跳过。
- **抽取结构优化**：`extract.js` 将 `H1`–`H6` 始终视为块级（修复 `display:inline` 标题如 Stripe Docs）、扩展 `hostOfBlocks` 支持标准行内 `<a>` 包裹整张卡片时按内部块拆出标题与摘要（如 BBC 新闻卡）、改进 `controlGroup` / `unwrapControl` 拆出顶栏/胶囊链接条同时保护带括号附注的短标题与提交信息（如 HN `Evangelion UI (ff.bio)` 与 GitHub `(#274905)`）。
- **渲染排版引擎全面重构（`render.js` / `render-queue.js`）**：
  - **内盒穿透与多层横排解包**：新增 `soleBoxChild` 与多层 `unwrapRowFlow`，译文落在带边框 / 背景 / 交互的内层元素内部（MDN 侧栏与目录左竖线、按钮边框、分隔符 `|` 之前、GitHub `inline-flex > grid > block` 按钮），并补全嵌套子盒的「仅译文」隐藏与还原；
  - **按语义区分块级与行内**：移除粗暴的「父级 flex 或 nowrap 一律行内」，标题绝不横排，纵向侧栏 / 列表统一采用块级或可逆 `flexStack`（`flex-wrap: wrap` + `flex: 0 0 100%` + 前导图标缩进 `leadingIconIndent`，还原时 `restoreStyles` 无损恢复），横排导航条与紧凑按钮/胶囊行内追加，单行省略元素（`text-overflow: ellipsis` + `nowrap`）保持单行省略并挂 `title`；补全 `partial` 单元在横排 flex 容器内的处理；
  - **更准的裁切与版面自愈**：修复 `navMisfit` 因中文字体盒高略高于英文（+2–4px）误撤同行导航的问题（Wikipedia 误撤 7 → 0、BBC 15 → 1）；`clipBox` 补齐横向 `overflow-x: hidden` 裁切检测；`checkClippedNow` 自动将横排丑陋折行 / 两列挤压按钮升级为就地堆叠（`inlineWrapped`）、将 1–2 字竖柱收口为单行省略或悬停提示（`narrowPillar`），并在顶栏导航撑出页面横向滚动条时按 `scrollWidth` 实际缩减校验从最右侧依次转为悬停提示（MDN 横向滚动 45px → 0，且不误伤瀑布流页面）；
  - **视觉细节**：`typographySource` 主体阈值调优（0.6 → 0.48）修复长域名 HN 标题颜色继承，块级垂直间距按标题 / 短标签 / 正文分层（`0.22em` / `0.16em` / `0.35em`）。
- **实测与回归验证**：
  - 14 站真实网站 `eval:layout` 复测（有效 13 站，Stack Overflow 遇重定向）：新增横向滚动 **0 站**，Wikipedia / HN / MDN / React / Next.js / BBC / Notion 全部 **0 裁切、0 遮挡、0 溢出**，逐站截图人工核查无窄柱、无两列挤压、无框外错位；
  - 单元测试 146 → **157** 全通过，`npm run typecheck` 0 错误，全部 **9 套**浏览器端到端套件（`test:e2e` 27、`test:extract` 49、`test:social` 30、`test:lazy` 13、`test:dynamic` 11、`test:regression` 11、`test:compat` 8、`test:frames` 8、`test:ui`）全通过。

## 剩余版面问题（第 4 轮后）
1. YouTube 播放器广告层盖在译文上：页面本来的设计，不影响阅读，评测仍计入。（整块可点的透明链接层第 6 轮起不再计入）
2. YouTube 商品货架的定高卡片标题：译文放不下，改为悬停提示。
3. 横向滑动的卡片轨道（MSN、AP News）里个别译文超出轨道可见范围。

## 剩余漏抽（按损失占比，第 2 轮后）
1. ~~`filtered-other` 1.5%~~：第 9 轮已移除导航 / 侧栏短链接与常见词过滤
2. ~~`short-control` 1.1%~~：第 9 轮已移除短按钮过滤，按钮短文案正常翻译
3. ~~`iframe` 0.9%~~：第 5 轮已支持
4. `shadow-dom` 0.3%：Reddit 头部组件里的少量文字
5. ~~`dialog` 0.1%~~：第 7 轮已支持打开态原生 `<dialog open>`
