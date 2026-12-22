# 第三方代码

- [Yank Note 3.93.1](https://github.com/purocean/yn/tree/v3.93.1) 的编辑器和本地服务位于 [`Vendor/YankNote`](Vendor/YankNote)。本项目包含修改后的集成代码，保留 [上游 AGPL 许可](Vendor/YankNote/LICENSE)及原作者声明。发行包使用 [该版本官方提供的 Electron 运行环境和平台依赖](https://github.com/purocean/yn/releases/tag/v3.93.1)。
- [Agent 侧栏声明](Sources/NotesContentFeature/CodexPlugin/THIRD_PARTY_NOTICES.md)记录了移植自 Zotero Agent 的文件和许可。笔记 Agent 依赖的 Zotero Agent 源码和许可位于 [`Plugins/NotesAgent/vendor/zotero-agent`](Plugins/NotesAgent/vendor/zotero-agent)。
- macOS 分类界面保留了 [SFSymbolsPicker](Sources/CategoryUI/SFSymbolsPicker-LICENSE.txt) 和 [Open Color](Sources/CategoryUI/OpenColor-LICENSE.txt) 的许可证与版权声明。
- Electron 和 Chromium 的第三方许可随各平台运行环境提供。npm 依赖及其版本见源码仓库中的锁文件。

- 本地文档结构与引用分析使用 [markdown-it](https://github.com/markdown-it/markdown-it) 与 parse5。markdown-it 复用 Yank Note 的依赖，许可随应用放在 Resources/markdown-it-LICENSE.txt。parse5 的许可随 HTML 编辑器分发。\n- 独立 HTML 编辑器使用 [CodeMirror 6](https://github.com/codemirror/lang-html) 和 [parse5](https://github.com/inikulin/parse5)。版本见 HTMLEditor/package-lock.json。应用内的 Resources/HTMLEditor/THIRD_PARTY.txt 包含构建时收集的全部前端依赖许可和版权信息。
