# Zotero Agent in PageWeave

The original import was [71df195](https://github.com/54yyyu/zotero-mcp/tree/71df195e77f83a035a5379fec946bd4b0b41c38e/plugin). The macOS sidebar in PageWeave 3.2 integrates the applicable portable changes through [9c67ea9](https://github.com/54yyyu/zotero-mcp/tree/9c67ea98631ccecb9090d048a8f91cbb1d6382b6/plugin). See the [comparison](https://github.com/54yyyu/zotero-mcp/compare/71df195e77f83a035a5379fec946bd4b0b41c38e...9c67ea98631ccecb9090d048a8f91cbb1d6382b6). Vendored code and adapted tests retain the upstream AGPL-3.0-or-later license, included here.

The desktop host keeps its own Node process adapter, Swift document bridge, HTML and Markdown selection handling, workspace permissions and serialized profile writes. It uses the portable agent, model picker, chat lifecycle, settings, diagram and math renderers, and translations. The Mac resolver uses the upstream npm executable lookup and also compares the desktop apps, PATH and the installed bridge. The host adapts the upstream model catalog cache and hidden-panel behavior to WebKit and Node.

The companion tests under ../../upstream-tests are adapted from plugin/test at the same revision. Test fixtures are excluded from the application. The integration does not install Zotero, its Python server, its updater or a Windows package.
