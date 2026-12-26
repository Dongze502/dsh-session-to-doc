# 发布帖草稿（2026-12-26，session-to-doc 0.3.0）

> 发布前请确认 npm / GitHub 上的 0.3.0 已可见；DSH-Rice 的 PR 合并并同步后，再把「DSH-Rice」那一条加进链接列表（见文末）。
> 配图用本仓库的 `assets/screenshot-1.png`（按钮）、`assets/screenshot-2.png`（文档面板）；深色图是 `assets/screenshot-3.png`。

## 标题（三选一）

1. 几十轮对话读不完？我给 DeepSeek Harness 写了个「按主题重排 + 可点击目录」的文档插件
2. 把一场长对话变成可交付的 Markdown：session-to-doc 0.3.0
3. 对话记录不该按时间铺开：一个 DeepSeek Harness 插件的 0.3.0

## 正文

和 AI 聊了几十轮之后，结论有了、方案定了，可要把这场讨论整理成一份能发给别人的文档时，还是只能从第一条消息开始往回翻。按时间导出的 Markdown 里，同一件事被切成几段，中间还夹着别的话题。

我给 DeepSeek Harness（DSH）写了个插件 **session-to-doc**：读取当前会话，按主题重新聚类，输出一份带大纲、章节层级和可点击目录的 Markdown 文档。

### 它和「按时间导出」的差别

拿一个实际测试过的会话举例：先定了「明天发布前小王整理发布清单、周五前小李提交测试报告」，中间聊了 `session_to_actions` 的 JSON 输出长什么样，又回到排期和日期换算。

- 按时间导出：4 轮对话平铺，同一主题出现两次；
- session-to-doc：4 个主题章节，每个只出现一次；每个叶子章节的标题都是陈述句（比如「相对截止时间对应的具体日期」），没有「用户询问了…」这种元描述。

### 怎么用

安装（DSH 插件 CLI）：

```bash
dsh plugin --profile web add dsh-session-to-doc
```

然后两种用法：

1. 输入框下方点「整理成文档」——弹出一个近似全屏的阅读面板，可以拖边缘改大小、调字号、一键复制 Markdown；
2. 或者在对话里说「整理成文档」，让模型调用 `session_to_doc` 工具，可选 `detailLevel`（concise / standard / detailed）、`includeToc`、`maxSectionBudget`。

### 0.3.0 做了什么

- **不再把系统提醒当对话**：DSH 会往用户消息里注入 `<system-reminder>`（运行环境、技能清单、时间等）。0.3.0 会先剔除这些，生成的文档里不会再出现「可用技能及加载条件清单」这种章节。
- **先证据、再成文**：第一轮只出大纲，并要求每个叶子章节列出它依据的对话片段编号；第二轮逐节调用模型，每节只看得到自己的证据片段，避免跨章借内容。
- **长会话不截断**：超过 18000 字的会话先分块提炼主题素材，再规划大纲。
- **质量自检**：大纲里有「用户询问了…」这类元描述、叶子缺证据、疑似同主题拆成两节，会自动返修一次。
- **确定性的 GitHub 风格目录**：跳过代码块里的 `#`、处理重复标题后缀、按最小标题级别缩进。

### 也说说不好的地方

- 逐节填充意味着一次整理要多次调用模型，要等；面板在整份文档生成完才出现；
- `evidence` 由模型自己挑，挑漏了那节可能只剩一句「[原始对话中相关信息较少]」；
- 目前只有 Web 端有按钮；`output.presentationMeta` 卡片还没做；
- 真实验收主要靠手工抽查，自动化测试用的是脚本化模型回复（37 个测试 + 客户端冒烟，全过）。

完整的限制列在 README 的「当前限制」里。

### 链接

- GitHub：https://github.com/Dongze502/dsh-session-to-doc
- npm：https://www.npmjs.com/package/dsh-session-to-doc
- DSH-Rice：https://rice.lanjiaotrade.com/plugins/free/Dongze502/dsh-session-to-doc （PR 合并后再加）
- 另一个插件（会话前的耗时预估 + 完成铃）：https://github.com/Dongze502/preflight-eta-chime

MIT 开源。有想要的功能欢迎开 Issue；如果工作流要小改（比如按你们模板导出 .docx、按周报格式整理），我在周末接一点 DSH 插件的小定制，范围和价格写在 [docs/CUSTOM.md](./CUSTOM.md) 里。

## 发到哪里（建议顺序）

1. **掘金**（技术细节多，适合这篇）；标签：DeepSeek、AI、开源、Markdown、插件
2. **V2EX 分享创造**（简短标题 + 链接 + 一图，正文不用全贴）
3. **知乎**「DeepSeek Harness」相关话题下的文章
4. **小红书 / 朋友圈**：用下面这段短文案 + `assets/screenshot-2.png`

## 短文案（小红书 / 朋友圈）

> 给 DeepSeek Harness 写了个插件：把几十轮、话题交错的对话，按主题重组成一份带可点击目录的 Markdown 文档。输入框下面点「整理成文档」就行，也能说一句「整理成文档」让模型调用工具。0.3.0 会剔除 system-reminder、按证据逐节写、长会话先分段提炼。MIT 开源，搜 dsh-session-to-doc 就能装。有想要的功能可以开 Issue～

## 发布清单

- [ ] npm 上 `dsh-session-to-doc` 的 `latest` 是 `0.3.0`
- [ ] GitHub 仓库首页显示 0.3.0（README、commit）
- [ ] DSH-Rice 收录 PR 是否合并（合并后把上面那条 DSH-Rice 链接留下，并可在 README 顶部加收录徽章）
- [ ] 帖子发出后，回来在 Issue 区/评论里回复
- [ ] 两个周末后看数据：下载、star、主动咨询数
