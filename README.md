# dsh-session-to-doc

[![npm](https://img.shields.io/npm/v/dsh-session-to-doc?color=0f172a)](https://www.npmjs.com/package/dsh-session-to-doc)
[![CI](https://github.com/Dongze502/dsh-session-to-doc/actions/workflows/ci.yml/badge.svg)](https://github.com/Dongze502/dsh-session-to-doc/actions/workflows/ci.yml)
[![license](https://img.shields.io/badge/license-MIT-0ea5e9.svg)](./LICENSE)
[![DSH](https://img.shields.io/badge/DSH-0.2.0--rc.2-6366f1.svg)](#版本与契约适用性)

把当前会话中一段又长又散的对话，**重新组织**成一份带大纲、章节层级和目录的结构化 Markdown 文档——而不是按时间顺序原样导出。

适合这些场景：**把讨论整理成交付文档**、从长对话里**导出 Markdown 存档**、把一次**需求评审 / 会议纪要**变成有章节的稿子、给对话生成**可跳转的目录（TOC、大纲）**。如果你的会话经常“先聊 A、岔到 B、又回 A”，这个插件会按主题合并，而不是按时间铺开。

> **有想要的功能？** 欢迎[开 Issue](https://github.com/Dongze502/dsh-session-to-doc/issues/new/choose)（bug、建议、定制都行）。也接受 **DSH 插件小定制与工作流咨询**：只有周末处理、不接急单，小改 ¥200–500 起；范围、流程和常见问题见 **[docs/CUSTOM.md](docs/CUSTOM.md)**。

![输入框下方的「整理成文档」按钮](assets/screenshot-1.png)

![整理结果：带 TOC 的 Markdown 文档](assets/screenshot-2.png)

<details>
<summary>深色主题下的同一面板</summary>

![深色主题](assets/screenshot-3.png)

</details>

这是一个 DSH（DeepSeek Harness）插件，同时提供三种入口，三者共用同一套编排代码：

1. **模型工具** `session_to_doc` —— 用户说“整理成文档”时由模型调用；
2. **界面按钮** —— 输入框下方常驻的「整理成文档」按钮，点一下直接生成并在弹层里展示（`client/client.js` + `POST /session-to-doc/generate`）；
3. **HTTP 端点** —— 上面那个按钮背后的接口，也可被脚本调用。

参数与返回值只有一份 canonical 形状；`output.render` 只投影纯文本。编译产物是一个**自包含的纯 JS 模块**，不依赖宿主之外的任何运行时包。

```
用户调用 session_to_doc / 点击「整理成文档」
        │
        ├─ 1. 从 ctx.sessions 提取会话文本（用户输入 + 助手最终回复；剔除 system-reminder）
        ├─ 2. 长会话（> 18000 字）按时间分块提炼「主题素材」——覆盖全量、不再裁剪中间
        ├─ 3. 第一轮 LLM：按主题聚类，产出 outline（标题 / 层级 / 字数预算 / 证据片段编号）
        │      └─ 质量自检（元描述标题、缺证据、同主题拆两节…）不过关 → 返修一次
        ├─ 4. 第二轮 LLM：**逐叶调用**，每节只看到自己的证据片段；预算超了写 notes
        ├─ 5. 确定性对账 + GitHub 风格 TOC（跳代码块、去重锚点）
        └─ 6. 组装：TOC 可选嵌入，outline/toc/notes 原样返回
```

## 版本与契约适用性

> **开发所用的 DSH 版本：`0.2.0-rc.2`（开发者预览版）。**
> 0.1.x / 0.2.x 都处于开发者预览阶段，插件契约、类型签名与服务名**可能随版本变动**。
> 升级 DSH 后请先核对下表的依赖版本，再重新构建并跑测试。

**兼容性实测**：同一份 0.3.0 构建也在 DSH `0.3.0-rc.4`（2026-12-26 的桌面版）上通过「整理成文档」按钮实机验证——对 12/19 的第三条会话生成的文档只有 4 个主题章节，不再出现由系统提醒派生的「运行环境…」「可用技能…」章节。

| 依赖 | 版本 | 用途 |
| --- | --- | --- |
| `@deepseek-ai/dsh` | `0.2.0-rc.2` | 宿主版本（仅用于核对契约） |
| `@deepseek-ai/cordis` | `4.0.4` | `Context` 类型（**仅类型**） |
| `@deepseek-ai/dsh-tools` | `0.2.0-rc.2` | `ToolDefinition` / `InferArgs` 等类型，以及测试里的 schema 对照 oracle（**仅开发期**） |
| `@deepseek-ai/dsh-session` | `0.2.0-rc.2` | `ctx.sessions`、`Session.deriveMessages()` 类型 |
| `@deepseek-ai/dsh-llm` | `0.2.0-rc.2` | `ctx.llm.stream()`、消息与 chunk 类型 |

所有 `@deepseek-ai/*` 都是 **devDependencies / 仅类型导入**：编译产物 `lib/index.js` 里没有任何运行时 `@deepseek-ai/*` import。原因和验证方式见下文“为什么没有运行时 import”。

本插件按以下契约实现：

- 插件最小形态：`export const name`、`export const inject = ['tools', 'sessions', 'llm']`、`export function apply(ctx)`。
- **`inject` 是授权列表**：`apply()` 里读到的每个 `ctx.*` 服务都必须在 `inject` 中声明（`tools` / `sessions` / `llm`），漏声明会导致插件不加载或能力静默失效。
- `execute` 是纯函数契约：只返回 `output.schema` 声明的 canonical JSON 值；基础设施故障直接 `throw`（标记为 `isError`），业务上的非理想结果仍正常返回 canonical 值并在返回值里标注。
- 参数校验：`detailLevel` / `includeToc` 的类型与枚举由注册时提交的 JSON Schema 描述，`execute` 内置的 `validateArguments()` 做同样的检查；DSL 表达不了的约束（`maxSectionBudget` 必须是有限正数且不小于 40）也在 `execute` 里手查。违规统一抛 `name: 'ToolArgsError'`、`code: 'INVALID_ARGS'`、`violations: string[]` 的错误，与 DSH 的 schema 违规同通道。

### 为什么没有运行时 import

DSH profile 的 `node_modules` 只装第三方包，**不提供 `@deepseek-ai/*`**；profile 里的插件入口如果顶层 `import { defineTool } from '@deepseek-ai/dsh-tools'`，加载时会直接失败：

```
Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@deepseek-ai/dsh-tools'
imported from ...\node_modules\session-to-doc\lib\index.js
```

表现就是插件页面显示“启用失败”。官方技能文档的措辞也是“A Host-only bundle needs no dependencies”。因此本插件：

- 不调用 `defineTool`，而是把一个**完整的 `ToolDefinition` 对象**交给 `ctx.tools.register()`（`defineTool` 本质上只是“编译 DSL + 包装 execute 做参数校验”的语法糖，这两步这里都自己做）；
- 仍然用 `defineTool` 的类型推导：参数 DSL 标成 `satisfies ParameterSchemaSpec`，参数类型由 `InferArgs<typeof PARAMETER_SPEC>` 得出；
- 提交的是手写的 JSON Schema（`PARAMETER_SCHEMA` / `OUTPUT_SCHEMA`），并由测试用 DSH 自己的 `parameterSchemaSpecToJsonSchema` / `valueSchemaSpecToJsonSchema` 做**逐字段对照**，确保与 `defineTool` 编译结果完全一致；
- 测试里还有一条用例直接扫描 `lib/index.js`，禁止出现 `import … from '@deepseek-ai/…'`，防止这个坑复发。

## 获取当前会话

同一套编排有两种触发方式：

| 方式 | 触发 | 说明 |
| --- | --- | --- |
| 自然语言 | 发送「整理成文档」「把这段讨论整理成文档」 | 模型根据工具 description 判断调用 `session_to_doc`，参数可自选 `detailLevel` 等。 |
| 界面按钮 | 点击输入框下方的「整理成文档」 | 直接 `POST /session-to-doc/generate`，用默认参数（`standard` + 带 TOC）生成，结果在弹层里展示，可一键复制 Markdown。 |

两条路都落到 `generateDocument(ctx, input)`，所以同一份会话在两种入口下产出同样的文档结构（按钮固定用默认参数，没有额外选项面板）。

### Web 按钮

按钮是一个 **client 半边插件**，与宿主 half 同包发布：

- `package.json` 里的 `dsh.client` 声明（`platform: "web"`、`immediately: true`、`inject: ["@deepseek-ai/dsh-client-ui-conversation"]`）与 `exports["./client"]` 让宿主把 `client/client.js` 作为浏览器模块加载；
- `client/client.js` 用 `window.__ModuleLoader__.load({ id: 'dsh-session-to-doc', factory(require) { ... } })` 注册一个懒工厂，React 从宿主模块表 `require('react')` 取（**不打包第二份 React、不走 CDN**）；
- 工厂通过 `ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({ name, id: 'dsh-session-to-doc', order: 40, inject: (sessionId) => ({...}) }, ComposerButton))` 挂到输入框下方的 dock；
- 组件只用 `--dsw-alias-*` 主题 token，不读别的插件的 DOM / 样式。
- 弹层正文是一个可滚动区域：外壳 `display: flex; flex-direction: column` + `max-height: 100%`，正文容器与 `pre` 都设 `flex: 1 1 auto; min-height: 0; overflow: auto`。少了 `min-height: 0` 时 flex 子项会保持内容高度，超长文档会被弹层裁掉且没有滚动条（只能整体复制）。`scripts/client-smoke.mjs` 里有对应的布局回归断言，故意删掉 `min-height: 0` 会让它失败。
- 弹层默认是**近似全屏的阅读器**：宽 `calc(100vw - 8px)`、高 `calc(100vh - 8px)`，外层遮罩只留 4px 边；标题旁有 `v0.2.6` 版本徽标。在 1280×720 屏 + 150% 缩放的约 863×453 CSS 视口里实测是 ~855×445，比 0.2.3 的 ~794×405 明显更满（0.2.4 曾试过 `min(1040px, 100vw-16px)`，因为和 92vw 只差 7% 所以看起来「没变化」，0.2.5 改成了直接按视口铺满）。
- **0.2.6 修复了弹层被输入框「框住」的根因**：`DocumentPanel` 原来直接渲染在 `conversation.composer.dock` 的 React 子树里，dock 的祖先元素对 `position: fixed` 建立了包含块并裁剪溢出，所以遮罩只能覆盖输入框下方一条、被窗口底部裁掉，看着像「窗口不能超过输入框」。现在用宿主模块表提供的 `require('react-dom').createPortal(overlay, document.body)` 把遮罩和面板挂到 `<body>` 下，彻底脱离 dock 的包含块/裁剪；`scripts/client-smoke.mjs` 的 `portalContainers` 断言确保渲染目标必须是 `document.body`（拿不到 `react-dom` 时退回原位渲染，只为测试环境兜底）。
- **看更多字的字号控制**：标题栏 `A−` / `A+` 把正文从默认 `12px` 调到 `10px–22px`（每次 1px，旁边显示当前像素值），行高也从 1.6 收紧到 1.45、正文内边距从 16px 减到 10px 12px；字号存 `localStorage` 的 `dsh-session-to-doc:font-size`。`恢复默认` 按钮一次清掉尺寸和字号（也可双击右下角）。底部常驻提示「拖动边缘或右下角调整窗口 · 双击右下角恢复默认」。
- **可拖拽**：右边缘调宽度、下边缘调高度、右下角同时调两者（18px 的斜线拖拽柄）；拖到窗口边界（视口减 8px）或最小尺寸 `320 × 220` 会停住。Pointer Events（`pointermove` / `pointerup` / `pointercancel` 监听在 `window` 上），拖动期间给 `body` 加 `user-select: none` 和对应的 `col-resize` / `row-resize` / `nwse-resize` 光标；调好的尺寸存进 `localStorage` 的 `dsh-session-to-doc:panel-size`，下次打开直接沿用（窗口变小会按视口自动收窄）。这些行为都有 `scripts/client-smoke.mjs` 里的断言覆盖：默认尺寸与版本号、字号 A−/A+ 与持久化、恢复默认、三个手柄、1:1 跟随、视口/最小值钳制、保存与恢复、双击复原。

宿主 half 在 `apply()` 里用 `ctx.inject(['webServer'], ...)` 等 Web 服务就绪后注册精确路由 `POST /session-to-doc/generate`，并用 `ctx.effect` 绑定路由的 disposer（卸载时可再次注册，不会撞 “duplicate exact route”）。

**这个端点会消耗模型调用**，所以按写接口收紧：

- `Host` 必须是回环权威（`127.0.0.1` / `localhost` / `[::1]`），缺失或不可解析一律 403；
- `Sec-Fetch-Site: cross-site` / `cross-origin` 一律 403；
- 带 `Origin` 时必须与 `Host` 同源；
- 只接受 `POST`（其它方法 405），body 上限 64 KiB，非法 JSON 400；
- 未知 `sessionId` 404、没有可整理的会话 409、流水线内部异常 500。

请求体：`{ sessionId?: string, detailLevel?, includeToc?, maxSectionBudget? }`；响应：`200 { ok: true, markdown, outline, toc, notes? }` 或 `{ ok: false, error }`。

## 工具定义

### `session_to_doc`

**description（写给模型看）**

> 将当前会话中的对话记录重新组织为一份结构化 Markdown 文档，而不是按时间顺序原样导出。适合在用户需要把一段讨论整理成可交付文档时调用。

**parameters**

| 参数 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `detailLevel` | `'concise' \| 'standard' \| 'detailed'` | `'standard'` | 章节填充的详细程度。`concise` 压低预算，`detailed` 放宽预算，`standard` 按信息密度分配。 |
| `includeToc` | `boolean` | `true` | 是否在文档开头嵌入目录。 |
| `maxSectionBudget` | `number`（可选） | — | 单章节最大字数上限。不传则由 AI 在规划阶段自行分配（内部上限 2000 字，超过 `maxSectionBudget` 的预算会被压缩并记录到 `notes`）。 |

> `default` 只是 schema 注解，DSH 运行时**不会**注入默认值；缺省值在 `execute` 内以 `args.detailLevel ?? 'standard'` 的方式落地。

**output.schema（对象根）**

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `markdown` | `string` | 最终完整文档；`includeToc` 为真时目录已插到正文开头。 |
| `outline` | `Array<{ title: string, level: number, budget: number }>` | 第一轮规划出的大纲，可直接用于 UI 卡片预览“准备怎么组织”。 |
| `toc` | `string` | 单独返回的目录字符串，始终生成（即使 `includeToc` 为 `false`），方便用户复制。 |
| `notes` | `string[]`（可选） | **附加字段**：仅在出现业务上的非理想结果时才返回，例如某章节信息不足、预算被压缩、较长会话走了分段提炼、剔除了系统注入提醒、大纲质检未完全通过、大纲规划失败降级、大纲外多出小节。无提示时该字段**不出现**。 |

> `notes` 是在你给的最小三元组之外**新增的可选字段**，用来满足“非理想结果仍然正常返回 canonical 值，并**在返回值里标注**”这一条——否则标注只能塞进 `markdown`，污染交付物。它已写入 `output.schema`（`additionalProperties: false`，但不在 `required` 里），是合法声明，不是未声明字段：主路径（一切顺利时）返回的仍是干净的三元组 `{ markdown, outline, toc }`，需要标注的调用方才读得到 `notes`。
>
> 这是对原三元组的**向后兼容扩展**。若宿主严格要求三元组，删除 schema 中的 `notes` 及 `execute` 里所有写入点即可，不影响主路径。

`output.render` 只做投影：

```ts
render(_args, value) {
  return [{ type: 'text', text: value.markdown }]
}
```

模型看到 Markdown，调用方拿到的仍是完整 canonical 对象。

## 工作流程

### 1. 提取会话文本

通过 `ctx.sessions` 解析“当前会话”：优先使用 `exec.agent.session`；若工具在无 agent 的上下文被直接调用，则退化为 `ctx.sessions.list()` 中 `seq` 最大的会话。

只纳入 **user 与 assistant 消息里的 text block**；tool 调用、tool 结果、思维链（reasoning）、图片与文件默认不纳入。

**剔除 DSH 注入的系统提醒**：会话里的 user 消息常常混着宿主注入的 `<system-reminder>…</system-reminder>`（运行时上下文、技能目录、时间采样等，实测一条会话里能占到 8 成以上）。`stripSystemReminders()` 会在纳入文本之前把这些块整段去掉（未闭合的也一并去掉），并计入 `reminderMessages` / `reminderChars`；只要有提醒被剔除，`notes` 里会写：

> 已忽略 N 条系统注入提醒（约 X 字），不参与主题规划。

如果一条 user 消息里只剩提醒、没有任何用户正文，它就不算一条有效消息——这避免了之前实测中出现过的「运行环境与协作约束说明」「可用技能及加载条件清单」这类并非用户讨论内容的章节。

**可引用的片段编号**：清洗后的文本被切成若干**片段**（一条消息一个片段，超过 6000 字的在段落边界继续切），每条以 `[片段 N · 用户|助手]` 开头编号。这个编号会贯穿后续所有阶段：分块摘要产出「主题素材」时带着片段编号，规划轮据此为每个叶子章节给出 `evidence`（直接相关的片段编号），填充轮则**只把这几段原文**交给那一节的写作调用。

**不再裁剪中间**：0.2.x 之前超过 60000 字的会话会保留头 65% + 尾 30%、丢掉中间并写一条 `会话过长（N 字），已裁剪中间 X 字…` 的提示。0.3.0 删掉了这条截断路径：文本（含片段标签）超过 **18000 字**时改走「分段提炼主题素材」（见下），原文不会被丢弃。

**空会话 / 过短会话**：有效文本（去空白后）不足 **200 字**时，不调用模型、不抛错，直接返回 `outline: []`、`toc: ''` 和一份说明性 Markdown（含有效字数与消息条数），`notes` 里注明“已跳过规划与填充”。

### 1.5 长会话：分段提炼主题素材（不再裁剪）

文本长度超过 `DIGEST_THRESHOLD_CHARS = 18000` 时：

1. 把全部片段按时间顺序切成每块 ≤ `DIGEST_CHUNK_CHARS = 12000` 字的块（块内仍是带 `[片段 N · 角色]` 编号的原文）。
2. 每块单独调用一次模型，要求只输出主题素材 JSON：`{"topics":[{"title":"…","facts":["…"],"fragments":[1,2]}]}` —— `title` 是陈述式主题名，`facts` 是该主题的关键事实/数字/取舍，`fragments` 是这一段内支撑它的原始片段编号。每块解析失败会重试一次；仍失败则记 `notes` 并用该块原文节选（前 3000 字）参与规划。
3. 把所有块的素材按 `【第 k 段主题素材】` 拼成一份 `material` 交给规划轮（素材里保留「片段：N、M」）；规划轮被明确告知「同一主题可能在多块中重复出现，必须合并」，其 `evidence` 也只能引用这些原始片段编号。
4. 填充轮不看素材摘要，而是按 `evidence` 回原对话取**原文片段**（见第 3 节）——摘要只负责“找主题、找证据”，写正文仍用原话。

块数超过 `MAX_DIGEST_CHUNKS = 12`（约 14 万字以上的会话）时，会按整段会话均匀抽取 12 块，并在 `notes` 中写明「会话极长，已从 N 个片段块中均匀抽取 12 块，其余 K 块未纳入」——这是**唯一**还会丢内容的情况，而且会明示。

走分段提炼时 `notes` 一定有：

> 会话较长（N 字），已分 K 段提炼主题素材后再规划，原文未截断。

### 2. 第一轮：规划 + 预算

prompt 的硬约束（与产品需求逐条对应）：

- 按主题聚类，**忽略对话轮次的先后顺序**；同一主题在对话中被其他话题打断过，必须合并到同一章节；
- 标题必须是陈述性的、可交付的，**禁止**“用户询问了……”“助手回答了……”这类元描述；
- 用嵌套编号列表表示层级，最多三级（JSON 里 `level` 为 1–3）；
- 为每个叶子章节分配建议字数预算（`maxSectionBudget` 存在时全部不得超过该值）；
- **给出证据**：每个叶子章节带 `evidence: number[]`，只能引用素材中真实出现过的 `[片段 N]` 编号；找不到直接相关片段的主题不许凭空造章节；
- 只输出 JSON：`{ outline: [{ title, level, budget, evidence }] }`；
- `detailLevel` 影响预算口径（`concise` 100–200 字、`standard` 200–400 字、`detailed` 500–800 字）；prompt 明确给出「先聚类，再命名，最后排版」四步法（第一步先列出所有主题、把指向同一主题的片段归组，一个主题只能一组），避免模型退化成按时间顺序复述。

解析侧做了容错：允许 JSON 被 ```` ```json ```` 围栏包裹；解析失败会用“上一次输出不是合法 JSON，请只输出 JSON”重试（`evidence` 缺失不视为解析错误）。

**质量门 + 返修（新增）**：解析成功后会跑 `auditOutline()`，检查——
1. **元描述标题**（`用户询问了…` / `助手回答了…` / `提问者提到…` 等，正则 `OUTLINE_META_TITLE`）；
2. **疑问句式标题**（以 为什么/如何/是否… 开头或带问号）；
3. **叶子缺证据**，或 `evidence` 引用了不存在的片段编号；
4. **同一主题被拆成两个叶子章节**（去标点后 bigram Dice 相似度 ≥ 0.75 且标题不相同，如「部署预算安排」与「预算安排部署」）。

有问题就把问题清单附在 prompt 末尾**返修一次**（要求重新输出完整大纲 JSON）。返修后仍不过关 → 仍然接受该大纲（规范化后继续走填充），但把未消除的问题写进 `notes`：「大纲质检仍有未消除的问题：…」；返修通过则 `notes` 不出现相关内容。解析失败两次、或质量返修后解析再失败时，走下面的降级。

**两次解析都失败时降级，不抛错**：返回 `outline: []`、一份 `# 未能生成结构化大纲` 的说明性 Markdown、把整段会话以 `> ` 引用原样转写（引用是必要的——否则 `### 用户` 会被当成标题进 TOC），并在 `notes` 记录 `大纲规划失败（…），已降级为原样转写。`。`execute` 里的 `throw` 只留给基础设施故障（provider 不可达、无可用模型等）；模型输出格式错误属于业务非理想结果，按契约应正常返回 canonical 值。

规范化时 `evidence` 只是内部字段：去重、排序、只保留正整数；**返回给调用方的 `outline` 仍严格是 `Array<{ title, level, budget }>`**（`evidence` 会被剥掉）。其余规范化：清标题、层级夹到 1–3 且不跳级、预算夹到 `[40, 2000]`、最多 40 节；若调用方给了 `maxSectionBudget`，再统一压缩到上限内并写入 `notes`。

### 3. 第二轮：逐叶填充（每节一次调用，只给证据片段）

0.3.0 起不再把整份大纲和整段对话一次性丢给模型写全文（**除非**大纲里的叶子全都没有可用的 `evidence`——此时退回旧的单次整文档填充 prompt 作为兼容兜底）。默认路径：

- 对每个**叶子章节**单独调用一次 LLM（有多少叶子就有多少次填充调用）；
- 这次调用能看到：目标章节标题（`目标章节：…`）、所在层级、字数预算、全文大纲（仅供定位）、详细程度，以及**只有该章节 `evidence` 指向的原始片段**（可能多个，按片段编号顺序拼接；超过 `MAX_LEAF_EVIDENCE_CHARS = 24000` 字时截掉排在后面的，并在 `notes` 记「章节「title」的证据片段过长，已略去排在后面的 N 个片段。」）；
- 其它章节的原文**不在 prompt 里**——「不得跨章借用」第一次成为物理隔离，而不只是口头约束；
- 写作约束沿用：信息不足写 `[原始对话中相关信息较少]`，不得编造；遵守字数预算；只输出这一节的正文，**不要输出标题、不要以 `#` 开头**（标题由系统按 outline 加）；不要在正文中嵌入目录（TOC 由系统下一步生成）；
- 模型若仍然自带标题：`leafBodyFromReply()` 会用 `parseMarkdownDocument` 把与目标同名的 section 的正文合并抽出，其它标题原样保留（交给对账处理）。
- 收尾检查：空回复 → 写入占位标记并 `notes.unshift('以下章节在模型正文中缺失，已用占位标记补齐：…')`；`turn.truncated`（模型达到输出上限）→ note `章节「…」的正文可能被截断（模型达到输出上限）。`；`countEffectiveChars(body) > budget` → note `章节「…」正文约 N 字，超过预算 B 字。`（**只提示，不截断**）。
- 最后按 outline 的顺序和层级，把标题 + 各叶正文拼回一份完整 Markdown（非叶章节只有标题），再交给下面的确定性对账。

不管走哪条路，草稿都会先过**确定性对账** `reconcileSections()`：按 ATX 标题解析（跳过 fenced code block 与 4 空格缩进代码块），按大纲顺序重排；同名标题合并为一节（“A 的两个片段合并到同一章节”的兜底）；缺失的叶子章节补占位标记；大纲之外的小节追加到文末——这些非理想情况都会记录到 `notes`。逐叶拼装后的正常结果不会触发这些提示。

### 4. 生成 TOC（确定性，不靠模型）

- 跳过 fenced code block 内的 `#` 行，避免把 shell / 代码注释误判为标题。围栏同时支持 ```` ``` ```` 与 `~~~`，且围栏最多允许 3 个空格缩进（CommonMark）；
- 4 个及以上空格缩进的行是 **indented code block**，其中的 `#` 不是标题，也不参与围栏状态的切换；
- 锚点按 GitHub 风格：标题转小写 → 移除 HTML 标签与 `* _ ~` 强调符 → 只保留字母/数字/空格/连字符 → 空格替换为 `-`；
- 重复锚点追加 `-1`、`-2` 等后缀；
- 缩进基准取文档中最小标题级别，逐级缩进 2 个空格，输出为 Markdown 列表链接。

**Setext 标题（`===` / `---` 下划线式）MVP 暂不支持**，只识别 ATX（`#`）标题；GitHub 也认 Setext，但对话整理产出的正文极少使用，后续可补。

### 5. 组装返回值

`includeToc` 为真时，把 `> **目录**\n\n${toc}\n\n${正文}` 放到文档开头（TOC 本身不参与标题层级）；`outline` 原样返回第一轮结果；`toc` 始终返回。

## 验收测试

`test/session-to-doc.test.mjs` 直接 `import` 编译产物 `lib/index.js`，因此驱动的是**真实注册出去的那个 definition**；`@deepseek-ai/dsh-tools` 只在测试进程里作为 oracle 使用，不进入产物。只有外围服务被替换：

- `ctx.tools`：捕获注册的 tool definition；
- `ctx.sessions`：返回脚本化的 Session（`deriveMessages()`）；
- `ctx.llm`：按调用顺序回放脚本化回复，yield `text-delta` + `finish`；
- `ctx.get('agentDefaultModel')`：返回固定的 provider / model。

主用例就是题目要求的**主题交错对话**：

| 时间线 | 内容 |
| --- | --- |
| A（第 1 轮） | 向量数据库选型标准：Milvus / Qdrant / pgvector |
| B（第 2 轮） | 岔开：团队排期 |
| A（第 3 轮） | 回到 A：最终选 Qdrant、压测指标 |
| C（第 4 轮） | 监控告警治理 |

断言覆盖：

- A 的两个片段（`A1-SENTINEL` / `A2-SENTINEL`）落在**同一个** `# 向量数据库选型结论` 章节，且全文只出现一次；
- B、C 各自独立成章，顺序为 A → B → C，而不是时间线的 A → B → A → C；
- 叶子章节标题是陈述性的，不出现“用户询问…”“助手回答…”；
- TOC 锚点为 GitHub 风格、可点击、按层级缩进、位于正文之前；重复标题自动带 `-1` / `-2` 后缀；
- 代码块（```` ```bash ```` / ```` ```js ```` / ```` ~~~yaml ````）与 4 空格缩进代码块里的 `#` 行没有被提取为 TOC 条目，也没有被解析成章节；
- 详细程度三档分别命中规划 prompt 的预算口径，并出现在每个叶子的填充 prompt 里；
- 过短会话不调模型、返回说明性文档；
- **长会话（约 7 万字）不再裁剪中间**：被切成多块 `topics` 摘要调用，每块 prompt < 16000 字，全部片段编号都被摘要覆盖；规划轮看到的是带 `DIGEST-FACT-…` 的素材而不是原文填充；`notes` 写「已分 N 段提炼主题素材后再规划，原文未截断」；
- **系统注入提醒被剔除**：把 `<system-reminder>…SENTINEL…</system-reminder>` 混进第一条用户消息后，规划 prompt 里没有该哨兵，`notes` 写「已忽略 1 条系统注入提醒…」，用户片段编号不偏移；
- **质量门返修一次**：第一版大纲带元描述标题、叶子缺 `evidence` → 第二次规划调用 prompt 含「上一次大纲未通过质量自检」「元描述」「缺少 evidence」，修正后 `notes` 不出现；返修仍带疑问句标题 → 仍接受但 `notes` 写「大纲质检仍有未消除的问题…」；
- **证据隔离**：A 叶的填充 prompt 含 A 的证据原文（`两千万条`）而不含 B 的原文（`两个人还在做上一个项目的收尾`），B 叶反之；每个返回的 `outline` 项只有 `title` / `level` / `budget` 三个键；
- **超预算写 notes**：叶子正文 400 字 > 预算 300 字 → note 含章节名与「超过预算」；正文不被截断；
- `internals.auditOutline()` 对元描述标题、缺证据、不存在的片段编号 99、疑似同主题拆分（bigram 相似度 0.8）都报出 issue；
- 缺失章节 / 大纲外小节都正常返回并写进 `notes`；
- `malformed JSON` 会重试一次；围栏包裹的 JSON 可解析；
- 两次都是 malformed JSON 时**降级**为原样转写（`outline: []`、`notes` 记录降级、正文不含被误判的标题），而不是抛错；
- 无默认模型时回退到第一个 provider / model；
- reasoning block 与 tool 消息不会进入 prompt；
- `includeToc: false` 时 `markdown` 不嵌 TOC，但 `toc` 字段仍然可用；
- 一切顺利时返回值不带 `notes` 字段（仍是干净三元组）；
- 非法 `maxSectionBudget`（0、负数、过小、NaN、Infinity）抛 `ToolArgsError`；
- `detailLevel: 'verbose'` 在任何模型调用之前被拦下；
- 注册出去的 `parameters` 与 `output.schema` 和 `defineTool` 对同一 DSL 的编译结果**逐字段相等**，且都通过 DSH 的 `assertSupportedJsonSchema`；
- 编译产物里**没有**任何运行时 `@deepseek-ai/*` import（防止“启用失败”复发）；
- `apply()` 在宿主 Web 服务上注册一个 `exact` 路由，路径为 `/session-to-doc/generate`；
- Web 端点拒绝非 `POST`、非回环 `Host`、跨站 `Sec-Fetch-Site`、异源 `Origin`、无 `Host` 与坏 JSON；
- Web 端点对 `sessionId` 返回 canonical 文档（含 TOC、`notes` 缺省时不出现、`Cache-Control: no-store`），未知会话 404、无会话 409、非法参数 400 且不触发模型调用。

当前结果：**37 个测试全部通过**（DSH `0.2.0-rc.2`，Node `v24.21.0`）；客户端冒烟断言仍全过。

```bash
# 构建 + 测试（在插件目录）
npm run verify
# 等价的直接命令
node node_modules/typescript/bin/tsc -p tsconfig.json
node test/session-to-doc.test.mjs
node scripts/client-smoke.mjs   # 浏览器 half 的结构性冒烟（假 __ModuleLoader__ + stub react）
```

> 测试脚本用 `node test/...` 直接运行，而不是 `node --test`：在受限沙箱里 `node --test` 需要 spawn 子进程并通过管道回传结果，会被拒绝（`spawn EPERM`）。脚本本身仍用 `node:test` 编写，换到普通终端时 `node --test test/session-to-doc.test.mjs` 同样可用。

## 安装到 DSH

1. 构建插件（产物在 `lib/`）：

   ```bash
   npm install
   npm run build
   ```

2. 让 DSH profile 能解析到包。profile 位于 `~/.dsh/profiles/<name>`（例如 `C:\Users\DONG\.dsh\profiles\desktop`），在其 `package.json` 里：
   - 把 `dsh-session-to-doc` 加入 `dependencies`（本地开发用 `link:` / `file:` 指向本目录）；
   - 把 `dsh-session-to-doc` 加入 `dsh.profile.bundles` 数组。

3. 把构建产物放进 profile 的 `node_modules`（或让包管理器装进去）。手工安装时，目标目录只需要下面这些，**不要**复制插件自己的 `node_modules`——它会和宿主的依赖树打架：

   ```
   <profile>/node_modules/dsh-session-to-doc/
     lib/index.js          # 宿主 half，零 @deepseek-ai 运行时依赖
     client/client.js      # 浏览器 half（composer 按钮），零构建、零运行时依赖
     package.json          # dsh.client 与 "./client" export 必须存在，否则按钮不会加载
     cordis.patch.yml
     README.md
   ```

4. 重启 DSH（或重新加载 profile）。加载成功后，模型侧会多出 `session_to_doc` 工具；`dsh-session-to-doc/cordis.patch.yml` 只做 `insert`，不替换任何官方组件：

   ```yaml
   - insert:
       - id: dsh-session-to-doc
         name: dsh-session-to-doc
   ```

> 改完源码后要重新 `npm run build`，并把 `lib/`、`client/`、`package.json`、`cordis.patch.yml`、`README.md` 重新复制进目标目录，然后完全退出 DSH（含托盘图标）再启动——工具注册表与浏览器模块表都只在启动时绑定。

## 开发

```bash
# 插件目录内；沙箱 / 受限环境必须把 store 与 cache 放进工作区
pnpm install \
  --node-linker=hoisted \
  --store-dir "$PWD/.pnpm-store" \
  --cache-dir "$PWD/.pnpm-cache"
npm run build
npm test
```

客户端文件是手写的浏览器模块，不需要额外构建步骤；`node --check client/client.js` 可以做语法自检。

**`--node-linker=hoisted` 是本地测试专用参数，故意不写进 `.npmrc`**：插件自己的 devDependencies 里带了 `@deepseek-ai/dsh-tools` 等包，pnpm 默认的 junction 布局下，Node ESM 会从 junction 路径向上找包，找不到只存在于虚拟 store 里的传递依赖（典型报错：`Cannot find package '@deepseek-ai/cosmokit' imported from ...@deepseek-ai/cordis/lib/index.js`）。hoisted 布局把传递依赖摊平到顶层 `node_modules`，测试才能在**没有 DSH 宿主**的目录里加载真实 `defineTool`。把它放在命令行而不是 `.npmrc`，是因为 `.npmrc` 有被 `npm pack` 带进发布包的风险，会污染下游安装环境；安装进 DSH profile 时 `@deepseek-ai/*` 由宿主提供，本来就不需要这个参数。

> 不要在 `.npmrc` 或命令行里写 `store-dir` / `cache-dir` 的**相对**路径：pnpm 在打开 store 索引时尚未按项目目录解析它们，会报 `[ERR_SQLITE_ERROR] unable to open database file`；用绝对路径（如上 `$PWD/...`）。

## 当前限制

- **调用次数**：短会话（≤ 18000 字）= 1 次规划 + 每个叶子 1 次填充（3 个叶子就是 4 次）；长会话先加每块 1 次摘要（可能重试）、还有一次质量返修的可能。`exec.signal` 透传到所有调用，取消以 `aborted` 结束。
- **长会话摘要本身消耗 token**：一块最多 12000 字 + 指令；超过 12 块（约 14 万字）会均匀抽 12 块并写 `notes` 说明未纳入的块数。素材里的 `facts` 是压缩后的，可能漏细节；但正文撰写用的是 `evidence` 指向的原文片段。
- **摘要块失败**会重试一次；仍失败则以该块原文节选（前 3000 字）参与规划并写 `notes`。
- **质量门只查 4 类问题**（元描述/疑问句标题、缺证据或证据编号不存在、bigram 相似度 ≥0.75 的重复叶子），并且最多返修一次；返修后仍不过关时只写 `notes`，不会死循环。
- **`evidence` 由模型自己挑选**：选漏了相关片段，那一节就可能写成 `[原始对话中相关信息较少]`，或者漏掉某些事实——目前没有召回器或引用核验。
- **逐叶填充的物理隔离是单向的**：每叶只给它的证据片段；但“选哪些证据”这一层仍只有 prompt 约束。
- 预算只约束 prompt，不做事后截断：超预算只在 `notes` 写「章节「…」正文约 N 字，超过预算 B 字」。
- 按钮固定使用默认参数（`standard` + 带 TOC），没有选项面板；需要别的参数走模型调用或直接 POST。
- 按钮请求不流式返回，弹层在整份文档生成完才出现；生成期间按钮显示「整理中…」。
- Web 端点只允许回环 + 同源，不做跨机调用；部署在反向代理后面时需要自行在代理层放行 `Host`。
- 会话提取只覆盖 user / assistant 的 text block；工具调用与思维链默认排除，后续可加开关。
- `output.presentationMeta` 卡片尚未实现；`outline` 字段已经预留好预览所需数据。
- 同一会话并发调用会各自跑完整条流水线，没有缓存。
- 未用真实模型做自动化回归（测试全是脚本化 LLM 回复）；真实模型对质量门、evidence 的遵守程度靠人工抽查。

## 发布与上架

仓库已经按「可开源 + 可上架 dshmarket」准备过：`LICENSE`（MIT）、`package.json` 元数据与 `engines.dsh`、`prepack` 构建、`.github/workflows/ci.yml`（构建 + 37 个测试 + 客户端冒烟 + 零运行时 `@deepseek-ai` import 检查）、`assets/icon-180.png` 市场卡片图标。

完整步骤见 **[docs/PUBLISHING.md](docs/PUBLISHING.md)**，包含：

- 为什么「上架 dshmarket」= 给 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 提 PR 加一个 `data/plugins/<owner>__<repo>.yml`（dshmarket 只是市场界面，不接受插件条目）；
- 建 GitHub 账号、建仓库、加 `dsh-plugin` topic、**等满 1 天**（CI 会查仓库年龄）；
- `npm publish`（包名 `dsh-session-to-doc`，已确认 npm 上未被占用）；
- 投稿 YAML 的全文、`category` 怎么选、图标与截图规则；
- 常见被拒原因清单与版本更新流程。

发布后的安装方式就变成一句：

```bash
dsh plugin --profile web add dsh-session-to-doc
```

## 许可

MIT，见 [LICENSE](LICENSE)。
