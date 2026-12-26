# Third-Party Notices

本项目在设计与后续实现中参考或计划复用以下开源项目的架构思路与 MIT 协议代码：

- **with-pebbly/aseprite-ai-artist** (MIT License) — https://github.com/with-pebbly/aseprite-ai-artist
  - 架构与源码审计借鉴：`in_connect` 重入保护（issue #16 防 `C stack overflow`）、`ws_generation` 代次丢弃、`preserving_site` 焦点恢复、导出时临时关闭 `gif.show_alert`、`prev_spr:close()` 异常安全清理。
- **oaktreegames/aseprite-live-mcp** (MIT License) — https://github.com/oaktreegames/aseprite-live-mcp
  - 借鉴：命名 `app.transaction` Undo 事务粒度、等距原语、失焦 `Timer` 保活思路。
- **Irmiyaa/aseprite-studio-mcp** — https://github.com/Irmiyaa/aseprite-studio-mcp
  - 借鉴：双模式架构思路、`ColorMode.INDEXED` 下 `a == 0 -> transparentColor`、Ordered Bayer Dither 矩阵（`checker`/`bayer2x2`/`bayer4x4`/`bayer8x8`）。

在实际移植任何源码文件时，必须在此文件及对应源码目录中完整保留原作者版权声明与 LICENSE 全文。
