# PageWeave 3.8.0 · Windows x64

本地 Markdown 与 HTML 编辑器 Windows 版，功能与界面对齐 macOS 3.8.0 版本，并内置 WebDAV 账号同步与 `.mdai/library.sqlite` 无缝兼容。

解压便携包文件夹后运行 `PageWeave.exe`（同目录的 `resources`、`locales` 和 DLL 需一并保留）。偏好、插件数据、AI 分类整理历史与加密凭据存放在当前 Windows 用户的配置目录中。

## 界面与核心特性（与 Mac 版一致）

### 1. 多文档分屏画布与后台编辑
- **同屏混排 Markdown 与 HTML**：顶栏提供**双栏、三栏、四宫格、宽屏**四个布局按钮与「`＋`」增加预览菜单；宽屏将当前文档置于靠近源码的宽栏，左侧上下排列两份参考文档。
- **拖拽自由分屏与交换**：将顶部标签拖入预览画布可按落点向**左、右、上、下分屏**（蓝色高亮胶囊提示「分屏预览 / 加入预览 / 交换位置」）；拖动预览卡片标题栏可交换位置；点击卡片右上角「`×`」仅关闭预览并保留顶部标签。
- **独立比例调节与定位**：拖动预览卡片之间或右侧源码栏分隔线自由调节比例，**双击分隔线恢复默认比例**（四宫格左右两列可独立调节上下高度）。在「编辑模式」下点击预览段落可自动定位并高亮右侧对应源码。
- **多对话并行与后台编辑**：切换文档、切换对话、收起侧栏或退出编辑模式后，已发送的修改仍指向原目标文档与选区，跟踪前后独立编辑偏移并在冲突时安全拒绝。

### 2. 编辑器内核（Yank Note + HTMLEditor）
- **Markdown**：完整复用仓库内的 **Yank Note 3.93.1**（Monaco 编辑器、数学公式、代码高亮、图表扩展、历史记录、Yank Note 扩展市场与设置窗口）。
- **HTML**：完整复用 **HTMLEditor**（CodeMirror 6 + `parse5` 静态隔离预览 + `pageweave://assets/` 本目录静态资源协议），保存时保留原文件 UTF-8 BOM 与换行符风格，禁用页面脚本与远程请求，支持预览选区到源码的精确偏移映射。

### 3. 左侧工作目录、分类编辑器与原文件入口
- **多工作目录与 `.mdai/library.sqlite`**：使用与 Mac 版完全一致的 `.mdai/library.sqlite` 存储分类树、文件归属、外部原文件入口与 AI 整理变更记录，同一工作目录可在 macOS 与 Windows 间直接共用。移除全部工作目录后回退显示本地笔记库。
- **Open Color + 图标分类编辑器**：支持 13 种明暗自适应 Open Color 配色与 58 个 SF Symbols 对应矢量图标（支持推荐/全部切换与关键字搜索），以及**「锁定层级」**同级拖拽排序开关。
- **多选与框选引用**：支持 `Ctrl` 点选、`Shift` 连选及空白处**拖框选择（Marquee Selection）**；同时选中 2 份以上文档时自动作为多文档上下文供笔记 Agent 引用；打开侧栏时 `Ctrl` 点击顶部标签或右键选择「引用到当前 AI 对话」可附带整篇快照。
- **原文件入口与笔记打包**：`Ctrl+O` 打开外部原件会留下青色链环入口（悬停查看原路径，支持导入副本、重新定位原文件、移除入口）；工作目录菜单与设置菜单支持**「打包笔记…」**按分类层级导出文件夹（自动排除外部入口）。

### 4. 34px 插件侧边栏轨与 21 个 MCP 工具
- 主工作区左侧设有与 Mac 版一致的 **34px 插件栏**，默认内置左侧**「笔记 Agent」**与右侧**「笔记脚本」**，可同时展开并自由拖拽宽度（笔记 Agent 可拉宽至占满剩余工作区），底部插件菜单支持添加外部 `manifest.json` 插件目录、重载与退出插件。
- 宿主完整实现 `pmaster_note_editor` **21 个 MCP 工具**（含 `replace_range`、`workspace_categories`、`workspace_sidebar`、`sidebar_history`、`sidebar_undo` 跨目录事务整轮撤销、`workspace_list/search/read/write/edit/trash`、`workspace_compare`、`workspace_links` 含 `missing_anchor` 锚点校验、`workspace_copy` 含附件跟随与冲突回滚、`document_outline`、`reveal_range`、`set_selection` 等）。
- 内置 `@agentclientprotocol/codex-acp` 2.9.0，本机安装 Node.js 24+ 并登录 Codex CLI（或配置 Claude Code / pi / OpenCode / Custom ACP）即可使用。

## WebDAV 账号同步

1. 点击左侧栏底部的云朵，填写 WebDAV 服务器 HTTPS 地址、用户名和密码。点击「连接并同步」，PageWeave 会验证账号，在 Windows 的“文档”下新建专用的 `PageWeave` 文件夹并下载笔记。遇到同名文件夹会另取新名。
2. **已有本地笔记**时，连接前点「更改」选择存放笔记的文件夹。点「验证并预览」，核对后点「确认双向同步」。该文件夹下支持的笔记、附件、新增目录和空目录都会同步，包括未加入侧栏的目录。不同账号的文件夹不能重叠。
3. 新账号默认勾选加密保存密码和自动同步，程序运行时每 10 分钟检查一次。连接后，自动同步开关立即生效。只有一个已保存密码并确认双向同步的账号时，可点云朵旁的圆形箭头立即同步。多账号时点云朵选择账号，再点「立即同步」。
4. 「更多选项」中可以预览更改、修改密码或本地文件夹、添加账号、解除连接。解除连接会保留本地和远端文件。预览中选「仅下载」会跳过上传并关闭自动同步。旧账号若提示核对范围，或上次只下载过，请先预览并确认双向同步。

两端同时修改时保留本地正文，远端副本存入相应目录的 `.mdai/conflicts/`。单侧删除只作提示，不会自动删除或恢复另一端内容。分类信息通过 `.mdai/catalog.json` 交换，本地 SQLite 数据库和冲突副本不会上传。

## 常用快捷键

- `Ctrl+N`：新建 Markdown 文档
- `Ctrl+O`：打开外部原文件并保留侧栏入口
- `Ctrl+S`：保存当前文档
- `Ctrl+E`：切换编辑模式（并排预览 + 源码）
- `Ctrl+K`：展开侧栏并聚焦筛选框
- `Ctrl+W`：关闭当前文档标签
- `Ctrl+Shift+L`：收起或展开左侧文件栏

## 从源码构建与测试

需要 Windows x64 与 Node.js 24 或更高版本：

```powershell
npm ci
npm ci --prefix HTMLEditor
npm ci --prefix Plugins/NotesAgent
npm ci --prefix Vendor/YankNote --ignore-scripts --legacy-peer-deps

# 构建并启动开发环境
npm start

# 运行 Windows 单元测试（SQLite 索引、跨目录撤销、21 个 MCP 工具、布局树与 WebDAV 同步）
npm run test:win

# 生成 Windows x64 便携版目录（输出至 build/PageWeave-Windows-x64/PageWeave.exe）
npm run package:win
```
