-- Aseprite AI Live Studio — Extension entry (Phase 1 placeholder)
-- Next step: implement local WebSocket client, token pairing, remote-edit toggle dialog, and app.transaction dispatcher.

function init(plugin)
  plugin:newCommand{
    id = "ai_live_studio_panel",
    title = "AI 实时控制面板 (AI Live Studio)",
    group = "file_scripts",
    onclick = function()
      app.alert("Aseprite AI Live Studio 骨架已就绪，下一步将接入 WebSocket 桥接与控制面板。")
    end
  }
end

function exit(plugin)
end
