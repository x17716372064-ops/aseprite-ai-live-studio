---
name: aseprite-ai-live-studio
description: 在打开的 Aseprite 窗口中实时绘制像素画、编辑多帧动画、Tilemap/等距视角、对比快照与导出 Unity/Godot 图集（非鼠标模拟）。
---

# Aseprite AI Live Studio Skill

本 Skill 仅提供工具选型与 Aseprite 运行时注意事项，不限制你的创作流程与风格。

- **连接与定位**：先调 `studio_status` 获取 `targetSpriteId`、当前图层/帧、选区边界和 `colorMode`。
- **小区域精准修改**：≤32×32 且色数较少时，`canvas_inspect(includeGrid=true)` + `draw_pixels(grid=...)` 直观且省 Token。
- **算法/大图/批量改帧**：优先使用 `exec_lua` 单次往返直接读写 `Image` 内存像素（目标毫秒级完成）。
- **视觉复核**：需要看整体效果时调 `canvas_snapshot(scale=8, includeImage=true)`；需要查孤立像素或超调色板色时可选调 `pixel_lint`。
- **导出**：当前打开文档优先用 `export_sheet`；离线多文件批处理用 `batch_run`。
