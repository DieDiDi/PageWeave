# 笔记 Agent

这是一个独立的笔记 Agent 插件。聊天界面、来源标签、消息渲染、历史与 ACP 会话使用本目录中移植的 Zotero Agent 代码。插件维护自己的服务、设置和会话记录。

## 在 PageWeave 笔记页打开

构建后，在 PageWeave 的笔记页从插件入口打开「笔记 Agent」。宿主按清单启动 Node.js 服务，并通过「当前笔记」权限传递打开的文档和选区。需要本机安装 Node.js 24 或更新版本。

在笔记源码或渲染预览里选中文字，选区会出现在输入框上方，点击可展开，点 × 可移除引用。输入框底部可选「自动、选区、光标处、整篇、仅问答」。「自动」优先使用选区，明确要求在光标处插入时会使用光标，其余情况下使用整篇。预览选区只有定位到 Markdown 或 HTML 源码后才能写入，无法定位时提示在源码中选取，仍可围绕所选文字提问。支持 HTTP MCP 的 Codex、Claude Code 和 Custom 能把修改提交到本轮编辑范围。每轮最多调用一次 `replace_range`。

**3.8.0 分屏和后台编辑**

点击预览会更新前台文档和后续提问的上下文。本轮编辑仍绑定提交时的原文档和范围。切换文档、切换对话、收起面板、退出编辑或关闭文档标签后，已发送的请求可以继续。编辑器跟踪原范围前后的独立改动，提交前检查原文、位置、磁盘内容及工作目录授权。原范围冲突时会拒绝本次替换。后台修改会保存到原文件，不会把正在阅读的文档切走。关闭文档标签后，无法依靠其他标签的撤销栈恢复该文件。

实时补充沿用当前轮次的编辑权限。指定另一选区或光标位置的追问会排队，分别保留提交时的目标。取消排队、轮次结束或授权失效时，宿主释放对应范围。跨文档引用仍是快照，只有本轮捕获的目标可以使用 `replace_range`。

内置侧栏使用 `notes.workspaceFiles` 权限，自动覆盖左侧已添加的所有工作目录。每轮请求由宿主校验目录列表的版本。多目录下访问文件要传 `workspace` 标识和相对路径 `path`。列出和搜索时省略这两个参数会查询全部目录，结果按条标注目录标识。`workspace_list`、`workspace_search`、`workspace_read` 可查询普通文件，读取会返回版本号。`workspace_write` 创建或覆盖，`workspace_edit` 替换一处唯一匹配，`workspace_trash` 将文件移至废纸篓。文件即使从未在标签栏打开也可以操作。覆盖、替换和删除必须提交当前版本。「仅问答」禁用写操作。其他模式可以跨文件处理，选区只用于精确定位。工作目录和文件内容可随请求发送给所选模型，历史记录不会随目录切换而清空。

内置 MCP 服务 `pmaster_note_editor` 为 Mac 侧栏提供 21 个工具。以下两个用于侧栏分类，沿用每个对话本轮的工作目录权限。

- `workspace_categories` 直接读取当前侧栏索引。可选 `workspace`，按 `name` 精确匹配分类名称（忽略大小写），或按 `categoryID` 选择具体分支。默认包含文件和所有子分类，`recursive: false` 只看本层，`includeFiles: false` 只看分类。每页最多 150 条，下一页传 `offset: nextOffset`。同名时核对目录标识和 `categoryPath`。入口仅提供名称、归属和 `itemID`，不暴露原件的绝对路径。
- `workspace_sidebar` 需要 `workspace`、`operation` 和该目录的 `version`。第一次从上一个工具的 `versions[workspace]` 取值，以后使用上次操作返回的 `version`。侧栏被手动修改、工作目录变化或版本冲突时应重新查询。分类操作不改磁盘文件或工作目录列表。

| operation | 其余参数 | 行为 |
| --- | --- | --- |
| create | name、targetID，可选 icon、colorHex | 在目标分类下新建，返回 categoryID |
| update | categoryID 以及至少一项 name、icon、colorHex | 更新名称、SF Symbol 图标或颜色，空字符串重置颜色 |
| move / reorder | categoryID，移动用 targetID，排序用可选 beforeID | 移动整个分支或在同级排序，省略 beforeID 移到末尾 |
| assign | targetID，paths 或 itemIDs 数组 | 按当前目录里的文件名或入口标识批量归类，有无效项则整批不提交 |
| remove_category | categoryID | 按明确要求移除分支，保留文件和入口 |
| add_shortcut | sourceWorkspace、path、targetID | 添加已授权目录内原件的入口 |
| remove_shortcuts | itemIDs 数组 | 按明确要求移除入口，保留原件 |
| expand / collapse | categoryID，可选 recursive | 在左侧展开或折叠 |

`targetID` 填本目录的分类标识，顶层或未分类用 `root`。展开和折叠时 `categoryID` 也可用 `root` 指代工作目录行。分类和文件标识不能跨工作目录套用。仅问答模式下只有查询工具可用。

内嵌版的会话和设置存放在 `~/Library/Application Support/com.vibecoding.projectmanage.PageWeave/PluginData/notes-agent/`。浏览器预览可以使用项目目录下的独立配置。

## 3.7.0 新增的 12 个 MCP 工具

下面的工具按对话和轮次授权。只读工具在「仅问答」中也可用。「自动」还可执行批量复制、撤销和编辑器定位。收到 `nextOffset` 后，把它作为下次同一查询的 `offset`。

| 工具 | 用法 |
| --- | --- |
| `workspace_compare` | 默认递归比对所有已添加目录。指定 `workspace` 和可选的 `paths` 限制范围，跨两个目录时加 `otherWorkspace` 和可选的 `otherPaths`。`filter` 可选 `all`、`duplicates`、`conflicts`、`unique`。按 SHA-256 分组，独立判断同名不同内容。 |
| `workspace_links` | 查指定目录中的反向引用、资源及失效链接。传 `path` 聚焦单个文档或附件，省略该参数则检查整库。`filter` 可选 `all`、`broken`、`attachments`、`shared`。单文件可用 `backlinks: false` 跳过全库反查。 |
| `workspace_copy` | 传 `workspace`、`destinationWorkspace` 和明确的文件清单 `paths`。可加 `destinationFolder`、`includeAttachments: true`、`dryRun: true`。复制和预演都需要操作权限。 |
| `sidebar_history` | 列出本机可见的整理记录，包括时间、操作次数、工作目录标识和撤销状态。传 `turnID` 查看该轮逐项变更。 |
| `sidebar_undo` | 用户明确要求时，传历史中的 `turnID`。检查目录是否都在，再在事务内核对变更并整轮恢复。 |
| `get_selection` | 获取编辑器此刻的选区、来源、文件和可用的源码偏移。没有选区时返回 `hasSelection: false`。 |
| `list_selections` | 查看本轮选区与文档引用快照，包括成功送达的补充消息。每项最多预览 4,000 个 UTF-16 单元。无引用时读取实时选区。 |
| `get_active_document` | 分页读取当前编辑器的最新源码和 `revision`，包括尚未保存的修改。 |
| `list_open_tabs` | 获取标签名称、`tabID`、当前状态及已授权的相对路径。后台外部标签只返回元数据。 |
| `document_outline` | 通过 `kind`、`tag` 或 `query` 过滤标题、表格、代码块和 HTML 元素。返回行列、范围及 `revision`。标题带 `sectionEnd`。 |
| `reveal_range` | 滚动并高亮对应源码。 |
| `set_selection` | 在编辑器中实际选中对应源码，供用户核对。 |

结构与定位工具默认指向当前文档，也可指定打开的 `tabID` 或工作目录内的 `workspace` 与 `path`。位置参数可使用唯一的原文 `text`，重复时传从 1 开始的 `occurrence`。也可提供同次读取的 `revision`、`from`、`to`，偏移基于统一为 LF 的源码，从 0 开始，以 UTF-16 计数，末位不含。行列从 1 开始。显示或选中范围都不会签发新的 `replace_range` 授权。

本地比对、链接分析、复制都使用磁盘文件。链接检查支持 Markdown 链接和图片、Wiki 引用、HTML 常见资源属性及 CSS 引用。检查本地文档的标题或锚点时，`missing_anchor` 表示文件存在但目标位置缺失。外链不联网验证。复制保留相对路径，默认不自动跟随其他笔记或隐藏文件，附件去重后在本机复制。目标内容相同则复用，遇到冲突整批停止。需要分类时继续使用 `workspace_categories` 和 `workspace_sidebar`。

只有本版开始的 AI 分类、归属、入口操作可按轮次撤销。变更明细在各自 `.mdai/library.sqlite` 中，本机 `sidebar-turns.sqlite` 仅记录轮次和涉及的目录标识。展开和折叠状态、实际文件复制及正文修改不在撤销范围内。手工改动若与本轮冲突，任何目录都不会被部分恢复。

## 3.4.1 实时补充与文件树引用

新安装的私有桥接使用 codex-acp 2.9.0，保留现有 Mac 版 2.1.1 的兼容路径。Codex ACP 声明支持 steering 时，按会话及当前请求标识顺序提交补充，共用本轮工作目录和编辑权限。收到 injected 才显示「已补充到本轮」。桥接返回 promptRequired 时由面板衔接下一轮。连接异常且无法确认是否送达时会提示核对，避免重复执行。

左侧文件树可多选 Markdown 和 HTML。内置 Agent 通过文件标识读取选中的文档快照，关闭多选后恢复编辑器上下文。外部文件入口可作为引用，工作目录的范围保持不变。

## 3.4 对话标签、追问与引用

一个面板的对话共用一条本地事件流，分别维护 Agent 会话、消息、编辑授权、草稿和追问队列。切换标签不取消回复。每条追问保留提交时的资料和目录标识，轮到发送时重新检查权限。旧选区作为文字快照，不能直接替换后来选中的文本。

用「引用标签页」选择多个已打开的 Markdown 或 HTML 文档，或在侧栏打开时 ⌘ 点击文档标签。引用按文件区分，同一文件重复添加会刷新快照。单份正文最多约 16 万个 UTF-16 代码单元，每轮引用合计约 30 万，选区优先。原始工作目录文件可通过工具读取最新版本。资料由用户选定后随问题发送给所选模型。

## 3.2 的侧栏更新

- 参考 [Zotero Agent 的版本检测](https://github.com/54yyyu/zotero-mcp/pull/924)，在 Mac 比较终端、ChatGPT、Codex 和 ACP 桥接自带的 CLI。以可运行的较新版本读取模型列表并发送消息。显式设置的 `CODEX_PATH` 优先。全局配置和终端命令保持原样。
- 模型和推理强度菜单在回复期间暂时禁用。停止回复时，已经到达的切换请求等本轮结束再执行。Agent 按可用状态分组。侧栏根据 ACP 返回的能力选择模型切换接口。
- 优先读取已知的模型列表。内置 Agent 的菜单缓存最多保留一天，程序文件变化时失效。自定义 Agent 不持久缓存。登录检查与对话使用同一个 Codex。
- 新对话即时打开，延迟返回的旧消息留在原会话。恢复对话优先使用原 Agent。无法恢复时提示上下文已中断，重新开始对话。保留旧的历史数据格式，合并积压中的历史写入。
- 隐藏面板时暂停上下文轮询，改进公式缩放、SVG 图表、权限选项、多语言提示和设置页滚动位置。源码与测试版本见 [UPSTREAM.md](vendor/zotero-agent/UPSTREAM.md)。

## 独立运行

在当前目录使用 Node.js 24 或更新版本执行：

```sh
npm install
npm run build
npm start
```

在浏览器打开终端显示的本机地址，默认是 `http://127.0.0.1:43178/`。点击「添加笔记」或把多份 Markdown 或 HTML 拖到输入框，选好 Agent 后发送问题。回答可以复制，也可以保存成新的 Markdown 文件。

Agent 使用本机已经安装和登录的 CLI。Codex、Claude Code 和 pi 分别需要相应的 `codex-acp`、`claude-agent-acp` 和 `pi-acp`。OpenCode 自带 ACP。若桥接不在 `PATH`，可用 `NOTES_AGENT_CODEX_ACP`、`NOTES_AGENT_CLAUDE_ACP` 和 `NOTES_AGENT_PI_ACP` 指定路径。

Codex 设置会显示桥接包 `@agentclientprotocol/codex-acp`、所需版本和安装位置。缺少桥接或私有安装需要修复时，点「安装到插件私有目录」，使用本机 npm 将指定版本安装到该插件数据目录下的 `bridges`，然后重新检测并读取模型列表。

在「设置 → Agent → Custom」可接入本机已安装的 stdio ACP Agent。命令填可执行程序名或绝对路径，参数用 JSON 字符串数组，环境变量用 JSON 对象。保存后在新对话中使用。Custom 的模式由接入的程序提供，支持恢复的 Agent 可在历史对话里继续。

会话记录、设置与工作区存放在本目录的 `.data/`，可以用 `npm start -- --data-dir=/path/to/profile --port=43179` 运行另一套隔离环境。附带的正文随聊天请求交给所选 Agent。

## 构建笔记页适配器

独立界面构建后，用 `npm start -- --embed` 开启可配对的本地服务。适配器通过笔记页已有的 Yank Note 用户插件入口注册独立面板，使用自己的 ACP 连接。嵌入后，当前编辑器的 Markdown 和选区可出现在来源区。

```sh
node yank-note/build.mjs --token-file .data/embed-token
```

生成的 `yank-note/dist/plugin-notes-agent.js` 含有嵌入配对密钥，可在隔离的 Yank Note 配置目录里验收。更换端口时，在构建命令里指定相同的 `--origin`。将此文件安装到日常使用的 PageWeave 是单独的操作。

## 源码与验证

- `vendor/zotero-agent/` 保留 Zotero Agent 的共享代码和 AGPL 许可。
- `web/`、`runtime/` 和 `yank-note/` 分别适配浏览器、独立进程和笔记页。
- `npm test` 使用模拟 Agent 验证本地接口。
