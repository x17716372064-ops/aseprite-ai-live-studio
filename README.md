# Aseprite AI Live Studio

面向 **Aseprite 1.3+** 的双模式实时 AI 操控插件与 MCP 服务端 —— **100% 软件内原生 Lua API 实时操控，不模拟鼠标、不抢焦点**。

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

## 核心特性

- **真正软件内实时操控**：通过本地 WebSocket（`127.0.0.1`）+ Aseprite Lua 扩展直接操作内存中的 `Sprite` / `Image` / `Layer` / `Frame` / `Palette` / `Tilemap`，毫秒级响应。
- **双模式架构**：默认 Live 实时操控当前窗口；离线多文件批处理走 Headless CLI（`aseprite -b`），自动拦截覆写正在打开的同名文件。
- **纯赋能、零说教**：精炼扁平的 **11 个 MCP 工具**（Codex 友好 Schema），同时提供完整原生 API 的 `exec_lua` 逃生舱；`pixel_lint` 为纯可选体检工具，不限制 AI 上限。
- **工程级安全与稳定**（历经 5 轮、25 个攻击点红蓝对抗加固）：
  - 拒绝跨站 WebSocket `Origin`（防 CSWSH），256-bit 随机 Token 原子写 `session.json`；
  - 独立守护 Bridge 进程（多 AI 会话并行不抢端口，单个会话退出不断连，空闲 10 分钟自毁）；
  - `debug.sethook` 步长指令预算熔断，防止死循环冻结 Aseprite 主线程；
  - `targetSpriteId` 防切标签页漂移、按 Sprite 串行队列、读写幂等分离、导出临时文件校验后原子替换；
  - Windows 中文路径防护、热重载防幽灵双连、`deadlineMs` 过期指令丢弃、防御型 RFC 8259 JSON 编解码。

## ⚡ AI 一键安装

### 方式一：直接复制这句话发给你的 AI（Codex / Claude Code / Cursor / Antigravity）

> 请帮我克隆 `https://github.com/x17716372064-ops/aseprite-ai-live-studio.git`，在目录里运行 `npm run setup -- --client=codex`（如果你用的是 Cursor 或 Claude，可改成 `--client=cursor` / `--client=claude` / `--client=all`），帮我完成构建、安装 Aseprite 扩展并配置 MCP。

### 方式二：终端一键脚本

**Windows (PowerShell)**：
```powershell
git clone https://github.com/x17716372064-ops/aseprite-ai-live-studio.git; cd aseprite-ai-live-studio; npm run setup -- --client=all
```

**macOS / Linux**：
```bash
git clone https://github.com/x17716372064-ops/aseprite-ai-live-studio.git && cd aseprite-ai-live-studio && npm run setup -- --client=all
```

> 支持参数：`--client=codex`（默认）、`--client=cursor`、`--client=claude`、`--client=all`、`--no-plugin`、`--dry-run`。  
> 在 Codex 模式下，默认由本地插件 `.mcp.json` 独占注册 `aseprite` 并自动清理重复的 `[mcp_servers.aseprite]`（旧版升级重跑一次 `npm run setup -- --client=codex` 即可自动去重）。  
> 只需要单独安装 Aseprite 扩展包的用户，也可直接从 [GitHub Releases](https://github.com/x17716372064-ops/aseprite-ai-live-studio/releases) 下载 `aseprite-ai-live-studio.aseprite-extension`。

### 诊断体检（推荐排查用）

```bash
npm run doctor
```

一键只读检查服务端构建、Aseprite 扩展 SHA256 同步、Bridge Daemon `/health`、Codex 同名双注册冲突与相关进程数量。

---

## 快速开始（手动）

### 1. 构建并安装扩展

```bash
npm install
npm run build
npm run install:ext
```

（可选）打包分发用的 `.aseprite-extension` 文件：

```bash
npm run package:ext
# 输出: dist/aseprite-ai-live-studio.aseprite-extension
```

安装完成后重启 Aseprite，菜单 **文件 → 脚本 → AI 实时控制面板 (AI Live Studio)** 可查看连接状态和切换「允许 AI 远程实时编辑画布」开关。

### 2. 配置 AI 客户端（MCP）

#### OpenAI Codex CLI（`~/.codex/config.toml`）

```toml
[mcp_servers.aseprite]
command = "node"
args = ["d:/项目/aseprite插件/packages/server/dist/index.js"]

# 可选：若使用第三方中转 responses 网关且长对话易 HTTP 400，可开启紧凑模式（不影响官方默认满血体验）
# [mcp_servers.aseprite.env]
# ASEPRITE_COMPACT_MODE = "1"
```

#### Claude Code / Cursor / Antigravity（`mcpServers` JSON）

```json
{
  "mcpServers": {
    "aseprite": {
      "command": "node",
      "args": ["d:/项目/aseprite插件/packages/server/dist/index.js"]
    }
  }
}
```

## 工具一览（12 个）

| 工具 | 说明 |
| :--- | :--- |
| `studio_status` | 查询连接状态、实例 ID、打开文档列表、激活图层/帧、选区与前背景色 |
| `canvas_inspect` | 读取文档元数据、图层树（含 `isLinked`/`isTilemap`）、Tag、调色板、`diffBounds` 手改感知及小图字符网格 |
| `canvas_snapshot` | 渲染放大预览 PNG（支持单帧、多帧 `frames` Contact Sheet、`compareSnapshot` Before/After 并排对比图） |
| `snapshot_manage` | 按需保存 / 列出 / 恢复 / 删除命名 `.aseprite` 磁盘快照（自动 LRU 清理，上限 512MB） |
| `draw_pixels` | 批量写入像素、紧凑字符网格或几何原语（`line`/`rect`/`ellipse`/`iso_tile`） |
| `pixel_lint` | 可选只读体检（孤立像素、非调色板色、双像素厚线 `doubles`、颜色直方图 `histogram`） |
| `palette_manage` | 读取 / 替换 / 修改调色板颜色 |
| `layer_manage` | 图层列表 / 新建（支持 Tilemap 与混合模式）/ 重命名 / 显隐与不透明度 / 删除 |
| `frame_manage` | 帧列表 / 新增（空帧或复制） / 改时长 / 删除 / 添加动画 Tag / 洋葱皮开关 |
| `export_sheet` | 导出 PNG 图集 + JSON（`hash`/`array`），支持 **`engine: unity/godot`** 与无窗口 CLI 自动回退 |
| `batch_run` | Headless `aseprite -b` 批处理（自动保护 Live 打开的同名文件） |
| `exec_lua` | 完整 Aseprite 原生 Lua API + 高速 Helper 库 **`H`**（描边/填充/色相偏移/抖动/Tilemap/选区等），带指令预算熔断 |

## 文档

- [架构设计与红蓝对抗报告](docs/ARCHITECTURE.md)
- [AGENTS.md（Codex 指令包）](AGENTS.md)
- [Skill 文件](skills/aseprite-pixel-craft/SKILL.md)
- [第三方开源声明](THIRD_PARTY_NOTICES.md)

## License

[MIT License](LICENSE) © 2026 x17716372064-ops
