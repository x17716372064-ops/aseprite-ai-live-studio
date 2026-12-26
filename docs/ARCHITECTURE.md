# Aseprite AI Live Studio — 缝合架构设计文档（Blueprint）

> 基于 GitHub 成熟开源 Aseprite MCP 项目的优势整合设计，目标：**全方位全功能、双模式运行、分层工具接口、可命名 Undo 事务安全、自用优先且兼容后续开源发布**。

---

## 1. 设计决策总览（已确认）

| 维度 | 决策 |
| :--- | :--- |
| **核心定位** | 自用/团队为主，兼顾后续开源（架构干净、易魔改、快速落地可用） |
| **目标场景** | 全方位全功能：角色/道具精修、逐帧动画、Tilemap/等距视角、批量自动化 |
| **运行架构** | **双模式**：默认 WebSocket Live 实时操控当前窗口；批量导出/无窗口任务自动走 Headless CLI（`aseprite -b`） |
| **接口设计** | **分层混合模式**：精炼核心 MCP Tools（高频操作）+ 事务级 Lua 代码执行通道（复杂批量/低往返） |
| **技术栈** | TypeScript / Node.js（MCP Server & Bridge）+ Lua（Aseprite 扩展） |
| **安全策略** | **平衡模式**：`app.transaction` 可命名 Undo 事务 + 仅 `127.0.0.1` 回环 + **拒绝非空 `Origin`（防 CSWSH）** + **256-bit 随机 Token**（用户专属目录 + ACL） + 隐藏式菜单「允许远程编辑」开关 + **`exec_lua` `debug.sethook` 预算熔断** |
| **会话交互优先** | 零摩擦后台自动连接/重连；上下文自动带激活图层/帧/选区/前背景色及手改 Diff Bounds；编辑返回极简摘要 + 警告 + 语义化回滚点 |
| **导出优先级** | 通用精灵图集（PNG + JSON Hash/Array + GIF/WebP 预览），预留 Unity/Godot Exporter 扩展点 |
| **多模型兼容** | 标准 stdio MCP（主力适配 **Codex**，兼容 Claude / Gemini / Cursor）+ 精简渐进式 Skill / `AGENTS.md` |
| **速度优化** | 三层优化：批量/单次 `exec_lua` 往返（≤100ms）、内存像素缓冲区直读直写、紧凑字符网格编码降 Token |
| **设计哲学** | **纯赋能、零说教**：工具只提供高速、无损、客观的能力与事实数据，不强行限制 AI 的创作步骤与上限 |
| **成品质量** | 提供可选的 `pixel_lint` 体检工具与双回读能力（字符网格 + 放大 PNG），由 AI 按需主动调用，不做强制拦截或说教 |
| **Schema / 视觉回传** | Codex 友好扁平 Schema（工具数控制在 10~12 个）；默认返回紧凑字符网格，按需 `includeImage=true` 附带放大 PNG Base64 或路径 |
| **开源合规** | 以 MIT 协议为目标，移植/借鉴代码均在 `THIRD_PARTY_NOTICES.md` 中保留原始版权声明 |

---

## 2. 开源项目“缝合”来源矩阵

| 源项目 | 协议 | 吸取的核心能力 |
| :--- | :--- | :--- |
| `with-pebbly/aseprite-ai-artist` | MIT | **主力基座**：TypeScript MCP Server、本地 WebSocket 独立桥接架构、Aseprite Lua 扩展、像素字符网格回读与孤立像素/调色板检查 |
| `ParthMmm/aseprite-mcp` | 借鉴思路 | **Code Mode 思路**：事务级 Lua 脚本执行通道，单次往返完成复杂绘图/批量改帧（~50-80ms） |
| `oaktreegames/aseprite-live-mcp` | MIT | 命名 `app.transaction` Undo 事务粒度设计、等距视角（Isometric）绘图原语与 Tilemap 辅助思路 |
| `Irmiyaa/aseprite-studio-mcp` | 借鉴思路 | **双模式路由**：Live WebSocket 优先，离线/批量任务自动降级或路由到 Headless CLI（`aseprite -b`） |
| `diivi/aseprite-mcp` | 借鉴设计 | **工具分类目录与批处理能力参考**：图层/选区/调色板/滤镜/帧标签/通用导出能力清单（避免 100+ 零散工具撑爆上下文） |

> 注：未明确标注 MIT 的仓库仅借鉴公开架构思路，不直接复制源码；所有 MIT 来源的复用代码均保留 License 与版权说明。

---

## 3. 总体架构

```text
┌──────────────────────────────────────────────────────────┐
│   AI 客户端（Antigravity / Claude Code / Cursor / Codex） │
└──────────────────────────┬───────────────────────────────┘
                           │ MCP (stdio)
┌──────────────────────────▼───────────────────────────────┐
│              packages/server (TypeScript)                │
│  ┌────────────────────────────────────────────────────┐  │
│  │  Tool Registry (精炼核心工具 + exec_lua 通道)       │  │
│  └────────────────────────┬───────────────────────────┘  │
│  ┌────────────────────────▼───────────────────────────┐  │
│  │  Execution Router (双模式智能路由)                  │  │
│  │   ├─ Live 模式  → WebSocket Bridge (127.0.0.1)     │  │
│  │   └─ Batch 模式 → Headless CLI (aseprite -b)       │  │
│  └────────────────────────────────────────────────────┘  │
│  ┌────────────────────────────────────────────────────┐  │
│  │  Security & Session (配对 Token / 请求超时 / 日志)  │  │
│  └────────────────────────────────────────────────────┘  │
└─────────────┬──────────────────────────────┬─────────────┘
              │ ws://127.0.0.1:<port>        │ child_process
              ▼                              ▼
┌─────────────────────────────┐  ┌─────────────────────────┐
│ packages/extension (Lua)    │  │ aseprite -b (无头批处理) │
│  - 状态面板 / 允许编辑开关   │  │  - 批量导出图集/GIF/WebP │
│  - 配对 Token 校验           │  │  - 批量调色板转换        │
│  - app.transaction 事务封装  │  │  - 多文件自动化脚本      │
│  - 核心绘图 / 帧 / Tilemap  │  └─────────────────────────┘
│  - 像素网格回读 / Lint       │
│  - exec_lua 安全包装         │
└─────────────────────────────┘
```

---

## 4. MCP 工具分层设计（精炼不臃肿）

### A. 文档与状态（Document & Inspection）
- `studio_status`：检测 Live 连接、当前打开的 Sprite、Aseprite 版本、CLI 路径、远程编辑开关状态。
- `canvas_inspect`：读取画布元信息（尺寸、颜色模式、图层树、帧数、Tag、调色板）以及**像素字符网格 / 选区区域**。
- `canvas_snapshot`：导出当前帧或指定动画的放大预览图（PNG/GIF），供视觉检查与多模态 AI 回看。

### B. 像素绘制与精修（Drawing & Pixel Craft）
- `draw_pixels`：批量写入像素 / 线段 / 矩形 / 椭圆 / 填充 / 等距原语（单次 Undo 事务）。
- `pixel_lint`：检查孤立像素、非调色板颜色、断线/锯齿等像素画常见问题。
- `palette_manage`：读取、设置、替换颜色、生成渐变色阶、量化/约束到目标调色板。

### C. 图层、帧与动画（Layers, Frames & Animation）
- `layer_manage`：创建/重命名/删除/排序/显隐/不透明度/混合模式（含 Tilemap 图层）。
- `frame_manage`：新增/复制/删除/调整帧时长、创建与管理动画 Tag、洋葱皮状态切换。

### D. 通用导出与批处理（Export & Batch CLI）
- `export_sheet`：导出 PNG 精灵图集 + JSON（Hash/Array）、GIF/WebP 动图预览。
- `batch_run`：显式走 Headless CLI 对多文件目录执行批量导出、统一调色板或脚本任务。

### E. 高级逃生舱（Code Mode）
- `exec_lua`：开放**完整 Aseprite 原生 Lua API**（`app`/`Sprite`/`Image`/`Layer`/`Frame`/`Palette`/`Tilemap` 等）+ 轻量可选 pixel helper 函数；默认包裹 `app.transaction(name, fn)`（只读查询可显式关闭），单次往返完成复杂逻辑。受 **本地自动配对 Token + 127.0.0.1 回环 + 允许远程编辑开关** 保护，不阉割绘图能力。

---

## 5. 目录结构规划

```text
d:\项目\aseprite插件\
├── package.json                 # pnpm/npm workspace 根配置
├── README.md                    # 项目简介与快速开始
├── THIRD_PARTY_NOTICES.md       # 开源复用与版权声明
├── docs/
│   └── ARCHITECTURE.md          # 本架构设计文档
├── packages/
│   ├── server/                  # TypeScript MCP Server + WS Bridge + CLI Router
│   │   ├── src/
│   │   │   ├── bridge/          # 本地 WebSocket 服务、心跳与配对 Token
│   │   │   ├── cli/             # Headless CLI (aseprite -b) 封装
│   │   │   ├── tools/           # 分层 MCP 工具定义
│   │   │   └── index.ts         # MCP 入口
│   │   └── package.json
│   ├── extension/               # Aseprite Lua 扩展 (.aseprite-extension)
│   │   ├── package.json         # Aseprite 扩展清单
│   │   ├── main.lua             # 扩展入口、菜单与控制弹窗
│   │   ├── ws_client.lua        # WebSocket 客户端与消息分发
│   │   ├── handlers/            # 绘图、图层、帧、Tilemap、检查、Lua 事务
│   │   └── lib/                 # JSON 编解码与工具函数
│   └── shared/                  # 前后端共享的协议类型与常量
│       └── protocol.ts
└── scripts/                     # 打包 .aseprite-extension 与联调脚本
```

---

## 6. 多模型兼容（Codex 优先）、速度与质量规范

### 6.1 多模型与 Codex 适配
- **扁平化 Schema**：所有 MCP Tool 参数尽量扁平、避免深层 `oneOf/anyOf` 嵌套，工具总量控制在 **10~12 个**以内。
- **无说教指令包**：在仓库中提供极简 `skills/aseprite-pixel-craft/SKILL.md` 与 `AGENTS.md` 模板，**只介绍工具用法与 Aseprite API 踩坑避雷**，不强制规定 AI 的画画步骤或艺术风格，让强模型自由发挥。
- **可控视觉回传**：`canvas_inspect` 默认返回**紧凑调色板索引字符网格**（单像素 1 字符，极省 Token 且精确）；仅在需要视觉复核时通过 `includeImage=true` 或 `canvas_snapshot` 返回放大 PNG（Base64 或本地临时路径）。

### 6.2 三层速度优化
1. **往返压缩**：优先用批量参数或单次 `exec_lua` 事务完成整层/整帧绘图（目标单次 ≤100ms）。
2. **内存级直读直写**：Lua 侧优先直接读写 `Image` 对象像素缓冲区 / `img:pixels()`，避免逐点调用 `app.useTool` 和无谓落盘。
3. **自适应编码传输**：
   - **小区域/少色（≤32×32 且 ≤64 色）**：使用紧凑调色板索引字符块（单像素 1 字符，极省 Token）。
   - **RGB 大图 / 多色**：自动切换为稀疏坐标数组、矩形填充、Base64 RGBA 或直接走 `exec_lua` 程序化生成；读取侧返回统计信息/包围盒 + 按需放大 PNG（`includeImage=true`），避免 LLM 数错行列与 JSON 爆炸。

### 6.3 客观赋能与按需体检（不绑架模型）
- 编辑类工具默认只返回**客观事实**（修改的图层/帧、改动像素数、耗时 ms、事务名、Diff Bounds），不强行注入警告或拦路说教。
- 提供 `pixel_lint`（孤立像素、非调色板色、锯齿等检测）和 `canvas_snapshot` 作为**可选工具**，由 AI 根据任务需要自主决定何时调用、如何修改。
- `exec_lua` 保留完整 Aseprite 原生 Lua API，不设能力白名单阉割，上限完全交由模型能力决定。

### 6.4 AI 会话优先体验（零摩擦协作）
- **无感自动连接**：Aseprite 启动后扩展后台自动连接本地 `127.0.0.1` Bridge 并断线自动重连；配对 Token 写入本地用户目录配置文件自动共享，免去每次手动复制粘贴。扩展 UI 平时隐藏，仅在菜单保留极简状态/开关弹窗。
- **手改与选区感知**：`studio_status` / `canvas_inspect` 自动附带当前激活图层、当前帧、选区边界（Selection Bounds）、前景色/背景色，并支持返回相对上次 AI 操作后的像素差异区域（Diff Bounds），直接承接“把刚才我改的那块/框选的地方…”这类自然语言指令。
- **会话友好反馈与语义快照**：每次编辑返回极简客观摘要（影响的图层/帧、改动像素数、耗时 ms、事务名）；同时支持命名快照/回滚点，方便在对话里直接说“回到上上版配色”。
- **多方案对比图（Contact Sheet / Before-After）**：`canvas_snapshot` 支持将当前帧与指定快照（或多个临时变体）拼成一张放大对比 PNG，一次回传即可直观拍板。

### 6.5 工程可靠性与安全防御（第 1~5 轮红蓝对抗定稿）
- **防 CSWSH 与本地提权**：Bridge 强制拒绝任何跨站 `Origin` 头的 WebSocket 握手（仅放行无 `Origin` 或严格匹配 `ws/http://127.0.0.1:<wsPort>` 的 Aseprite 内置客户端请求）；会话使用 256-bit 随机 Token，写入 `%LOCALAPPDATA%\aseprite-ai-live-studio\session.json`（走 `.tmp` → `renameSync` **原子写**，依赖 Windows 用户目录 NTFS ACL 而非无效的 `0o600`）；Aseprite 扩展不暴露任何监听端口。
- **Token 脱敏与防间接提示词注入**：所有日志、错误响应与状态接口严禁回显 `token`；图层名、Tag 名、文件名、注释等外部文档元数据在 MCP Schema 中明确标识为不可信纯数据字段，不拼接进系统指令。
- **独立守护 Bridge（解耦 stdio 生命周期）**：MCP Server 只是轻量客户端，端口未监听时以 `detached: true`（Windows `windowsHide: true`）拉起**独立 Bridge 守护进程**，以 OS 绑定 `127.0.0.1:28475` 作原子选举；单个 Codex/Claude 会话退出不会杀掉 Bridge。断线重连时扩展**必先重读 `session.json`** 避免旧 Token 死循环；握手强校验 `protocolVersion` / `serverVersion`；无活跃连接且无在途请求超过 10 分钟自动退出。
- **多 Aseprite 实例与双键文档定位**：Bridge 为每个独立 Aseprite 进程分配 `instanceId`；单实例默认免填，多实例时 `targetSpriteId` 支持 `instanceId:spriteId` 复合键（有歧义立即报错列出全部实例与打开文档）。找不到目标时错误 `details` 直接返回当前 `sprites[]` 列表。Bridge 按 Sprite 维度加 FIFO 串行互斥队列。
- **`exec_lua` 步长熔断与事务保护**：使用 `debug.sethook(check, "", 10000)`（每 1 万条指令采样，接近零性能损耗）防死循环冻结主线程，支持 `maxInstructions` 显式放宽；保护默认 `debug.sethook` 不被误覆盖，不阉割任何原生 API。内置工具一律**先校验参数再进 `app.transaction`**；`exec_lua` 支持 `transactionName: null` 防嵌套事务，报错时返回 `partialWritePossible: true`。
- **防御型 Lua JSON 编解码器**：检测循环引用与最大深度（12 层），`userdata`/`function` 安全转描述字符串，`NaN`/`Infinity` 转 `null`（标记 `sanitized: true`），稀疏表转对象字典，确保 100% 产出合法 RFC 8259 JSON。
- **Aseprite 内部数据模型防护（Cel / Linked / Tilemap / ColorMode）**：内置工具统一使用 **Sprite 画布坐标系**，自动处理 `cel == nil` 按需创建、`cel.position` 负偏移/扩容；`canvas_inspect` 显式标注 `isLinked`、`celBounds`、`isTilemap`、`tileset`、`colorMode` 与 `transparentColor`；`draw_pixels` 自动按 `rgb`/`indexed`/`grayscale` 编码颜色。
- **WebSocket 传输加固与中文路径防护**：WebSocket 明确设置 `deflate = false`，放大 PNG 等大体积预览优先写纯 ASCII 临时文件只传短路径，由 Node.js 按需转 Base64；运行时通信/快照/预览统一走纯 ASCII 路径（用户名含中文时回退 8.3 短路径或纯 ASCII 临时目录），避免 Aseprite Lua `io.open` 乱码失败；最终成品导出到 Unicode 路径优先由 Node.js 搬运。
- **双模式防冲突与原子导出校验**：Execution Router 在执行 `batch_run`（`aseprite -b`）前，使用 `path.resolve` + `fs.realpathSync.native` + Windows 小写规范化比对目标文件是否已在 Live 窗口打开；已打开则拦截覆写并引导走 Live 模式。导出走「临时文件 → 校验退出码/stderr/文件大小>0/JSON 可解析 → 原子替换」，防止假成功与残骸覆写。
- **响应预算与断线幂等性**：Server 统一限制单次文本返回预算（默认 ~16KB），超出时结构化裁剪并返回 `truncated: true`，杜绝客户端截断导致 JSON 损坏。只读请求允许断线自动重试；写操作**严禁盲目自动重放**，断线时返回 `UNKNOWN_OUTCOME`（含 `requestId`）。
- **轻量磁盘快照（防爆内存与写放大）**：语义化快照默认**按需触发**（普通小改依赖原生 `Ctrl+Z`），存入纯 ASCII 临时目录，设 LRU 总容量上限（默认 512MB）；大文件（>20MB 或 >100 帧）默认只保留最近 3 份，且 `saveCopyAs` 必须在 `app.transaction` 之外执行。
- **崩溃 Epoch 与热重载防幽灵双连**：每次扩展连接生成唯一 `connectionEpoch`，重连或 `sprite.id` 变化即清空内存 Diff 基线（快照按路径+内容哈希关联）。Lua 全局表维护唯一实例句柄 `_G.__ASEPRITE_AI_LIVE_STUDIO__`，启动/卸载时强停旧 `Timer` 与旧 `WebSocket`；Bridge 按 `clientInstanceId` 执行**新连接踢旧连接**。
- **Lua 定时重连与防过期指令雪崩**：使用 `Timer { interval, ontick }` 实现心跳与指数退避重连。每条请求携带绝对截止时间 `deadlineMs`——Server 超时即从队列摘除，Lua 收到后发现 `now > deadlineMs` 直接丢弃返回 `EXPIRED`，防止用户关闭模态弹窗后积压指令倾泻到画布。

---

## 7. 分阶段落地路线图

- **Phase 1 — 最小闭环与稳定地基（MVP）**：打通 **单例 Bridge** + MCP stdio ⇄ Aseprite Lua 扩展（`Timer` 自动重连、本地共享 Token、极简开关弹窗、`studio_status` / `canvas_inspect` 紧凑字符块 / `exec_lua` 完整原生 API），在你当前的 Steam 版 Aseprite v1.3.18.7（`E:\Steam\steamapps\common\Aseprite\aseprite.exe`）上实测实时画图与 `Ctrl+Z`。
- **Phase 2 — 核心像素画、动画与快照工具**：完善 `draw_pixels`（含等距原语、紧凑字符块/RLE 写入）、`pixel_lint`（可选体检）、`palette_manage`、`layer_manage`、`frame_manage`、磁盘快照与 `canvas_snapshot`（含 Before/After 对比图）。
- **Phase 3 — 双模式批处理与防冲突导出**：接入 `aseprite -b` 封装与 Live 文件打开检测，完成 `export_sheet`（PNG + JSON Hash/Array + GIF/WebP）和 `batch_run`。
- **Phase 4 — 多模型指令包与开源准备**：编写无说教版 `AGENTS.md` 与 `skills/aseprite-pixel-craft/SKILL.md`、自动探测 Steam/独立版 Aseprite 路径、`.aseprite-extension` 打包脚本与回归测试。
