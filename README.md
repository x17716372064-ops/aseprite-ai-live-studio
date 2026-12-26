# Aseprite AI Live Studio

面向 **Aseprite 1.3+** 的双模式实时 AI 操控插件与 MCP 服务端。

- **Live 实时模式**：通过本地 WebSocket（`127.0.0.1`）+ Lua 扩展直接操作打开的 Aseprite 画布，支持命名 Undo 事务（`app.transaction`）。
- **Batch 批处理模式**：通过 Headless CLI（`aseprite -b`）完成批量导出、图集打包与多文件自动化。
- **分层工具接口**：精炼核心 MCP 工具 + 事务级 `exec_lua` 代码执行通道，兼顾易用性与极致速度。

详细设计与开源缝合来源见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 目录结构

- `packages/server` — TypeScript MCP Server、WebSocket 桥接与 CLI 路由
- `packages/extension` — Aseprite Lua 扩展源码（将打包为 `.aseprite-extension`）
- `packages/shared` — 共享通信协议类型
- `scripts` — 打包与调试脚本
- `docs` — 架构与使用文档

## 开发状态

目前处于 **骨架与架构设计已完成** 阶段，下一步将进入 Phase 1（MVP 实时通信闭环）。
