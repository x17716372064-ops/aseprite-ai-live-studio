-- Aseprite AI Live Studio — Live Lua Extension (Phase 1 MVP)
-- Single-instance handle guards against ghost Timer/WebSocket during hot-reload.

local function log_ext(msg)
  pcall(function()
    local lad = os.getenv("LOCALAPPDATA") or os.getenv("TEMP") or "/tmp"
    local f = io.open(lad .. "\\aseprite-ai-live-studio\\ext.log", "a")
    if f then
      f:write(os.date("%Y-%m-%d %H:%M:%S") .. " " .. tostring(msg) .. "\n")
      f:close()
    end
  end)
end

log_ext("main.lua loaded")

local src = debug.getinfo(1, "S").source
if src:sub(1, 1) == "@" then src = src:sub(2) end
local base_dir = app.fs.filePath(src)
local json_ok, json = pcall(dofile, app.fs.joinPath(base_dir, "lib/json.lua"))
if not json_ok then
  log_ext("FAILED to load json.lua: " .. tostring(json))
  error(json)
end
log_ext("json.lua loaded from " .. tostring(base_dir))

local tools_ok, core_tools = pcall(dofile, app.fs.joinPath(base_dir, "handlers/core_tools.lua"))
if not tools_ok then
  log_ext("FAILED to load core_tools.lua: " .. tostring(core_tools))
  error(core_tools)
end
log_ext("core_tools.lua loaded")

local helpers_ok, H = pcall(dofile, app.fs.joinPath(base_dir, "lib/helpers.lua"))
if not helpers_ok then
  log_ext("FAILED to load helpers.lua: " .. tostring(helpers_ok))
  H = {}
end
log_ext("helpers.lua loaded")

-- Clean up any previous instance loaded in the same Aseprite session.
if _G.__ASEPRITE_AI_LIVE_STUDIO__ then
  pcall(function() _G.__ASEPRITE_AI_LIVE_STUDIO__.shutdown() end)
end

local DEFAULT_INSTRUCTIONS = 5000000
local HOOK_STEP = 10000
local GRID_CHARS = ".0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!@#$"

local state = {
  instanceId = "ase-" .. tostring(os.time()) .. "-" .. tostring(math.random(1000, 9999)),
  connectionEpoch = 0,
  allowRemoteEdit = true,
  connected = false,
  lastError = "",
  ws = nil,
  timer = nil,
  reconnectTicks = 0,
  nextReconnectAt = 0,
  heartbeatTick = 0,
  inConnect = false,
  wsGeneration = 0,
  session = nil,
  dialog = nil,
  baselines = {},
}

-- Preserve the user's active sprite/layer/frame across every tool call (from pebbly audit).
local function preserving_site(fn)
  local prev_sprite = app.sprite
  local prev_layer = app.layer
  local prev_frame = app.frame
  local ok, a, b, c = xpcall(fn, function(e) return debug.traceback(tostring(e), 2) end)
  if prev_sprite then pcall(function() app.sprite = prev_sprite end) end
  if prev_layer then pcall(function() app.layer = prev_layer end) end
  if prev_frame then pcall(function() app.frame = prev_frame end) end
  if not ok then error(a, 0) end
  return a, b, c
end

-- Record a lightweight memory baseline (for sprites <= 128x128) to detect manual user edits via diffBounds.
local function capture_baseline(spr, frame_idx)
  if not spr or spr.width > 128 or spr.height > 128 then return end
  local fi = frame_idx or (app.activeFrame and app.activeFrame.frameNumber) or 1
  if fi < 1 or fi > #spr.frames then return end
  local flat = Image(spr.width, spr.height, ColorMode.RGB)
  flat:drawSprite(spr, fi)
  local key = tostring(spr.id) .. ":" .. tostring(fi)
  state.baselines[key] = { epoch = state.connectionEpoch, image = flat }
end

local function compute_diff_bounds(spr, frame_idx)
  if not spr or spr.width > 128 or spr.height > 128 then return nil end
  local key = tostring(spr.id) .. ":" .. tostring(frame_idx)
  local base = state.baselines[key]
  if not base or base.epoch ~= state.connectionEpoch then return nil end
  local old_img = base.image
  if old_img.width ~= spr.width or old_img.height ~= spr.height then return nil end
  local cur_img = Image(spr.width, spr.height, ColorMode.RGB)
  cur_img:drawSprite(spr, frame_idx)
  local min_x, min_y, max_x, max_y = 1e9, 1e9, -1e9, -1e9
  local changed = 0
  for y = 0, spr.height - 1 do
    for x = 0, spr.width - 1 do
      if old_img:getPixel(x, y) ~= cur_img:getPixel(x, y) then
        changed = changed + 1
        if x < min_x then min_x = x end
        if y < min_y then min_y = y end
        if x > max_x then max_x = x end
        if y > max_y then max_y = y end
      end
    end
  end
  if changed == 0 then return { changedPixels = 0 } end
  return {
    changedPixels = changed,
    x = min_x,
    y = min_y,
    w = max_x - min_x + 1,
    h = max_y - min_y + 1,
  }
end

local function get_runtime_dir()
  local lad = os.getenv("LOCALAPPDATA")
  if lad and lad:match("^[%z\1-\127]*$") then
    return app.fs.joinPath(lad, "aseprite-ai-live-studio")
  end
  local tmp = os.getenv("TEMP") or os.getenv("TMP") or "/tmp"
  return app.fs.joinPath(tmp, "aseprite-ai-live-studio")
end

local function get_session_path()
  return app.fs.joinPath(get_runtime_dir(), "session.json")
end

local function read_session()
  local p = get_session_path()
  local f = io.open(p, "r")
  if not f then return nil end
  local raw = f:read("*a")
  f:close()
  if not raw or raw == "" then return nil end
  local ok, data = pcall(json.decode, raw)
  if not ok or type(data) ~= "table" then return nil end
  if not data.token or not data.wsPort then return nil end
  return data
end

local function color_mode_name(cm)
  if cm == ColorMode.RGB then return "rgb"
  elseif cm == ColorMode.INDEXED then return "indexed"
  elseif cm == ColorMode.GRAY then return "grayscale"
  else return "unknown" end
end

local function sprite_summary(spr)
  local active_id = app.activeSprite and app.activeSprite.id or nil
  local fname = spr.filename or ""
  return {
    id = spr.id,
    targetSpriteId = state.instanceId .. ":" .. tostring(spr.id),
    name = (fname ~= "" and app.fs.fileName(fname)) or ("Sprite-" .. tostring(spr.id)),
    filename = fname,
    width = spr.width,
    height = spr.height,
    colorMode = color_mode_name(spr.colorMode),
    transparentColor = spr.transparentColor,
    frameCount = #spr.frames,
    layerCount = #spr.layers,
    isModified = spr.isModified,
    isActive = (active_id == spr.id),
  }
end

local function list_sprites()
  local out = {}
  for _, s in ipairs(app.sprites) do
    out[#out + 1] = sprite_summary(s)
  end
  return out
end

local function resolve_sprite(target_id)
  if not target_id or target_id == "" then
    if app.activeSprite then return app.activeSprite, nil end
    return nil, {
      code = "NO_ACTIVE_SPRITE",
      message = "No active sprite open in Aseprite.",
      details = { sprites = list_sprites() },
    }
  end

  local raw_id = tostring(target_id)
  local colon = raw_id:find(":", 1, true)
  if colon then
    raw_id = raw_id:sub(colon + 1)
  end

  local num_id = tonumber(raw_id)
  for _, s in ipairs(app.sprites) do
    if (num_id and s.id == num_id) or (s.filename ~= "" and s.filename:lower() == raw_id:lower()) then
      return s, nil
    end
  end

  return nil, {
    code = "SPRITE_NOT_FOUND",
    message = "Target sprite '" .. tostring(target_id) .. "' not found.",
    details = { sprites = list_sprites() },
  }
end

local function serialize_layers(layers, out, prefix)
  out = out or {}
  prefix = prefix or ""
  for i, l in ipairs(layers) do
    local entry = {
      index = i,
      name = l.name,
      path = prefix ~= "" and (prefix .. "/" .. l.name) or l.name,
      isVisible = l.isVisible,
      isEditable = l.isEditable,
      isGroup = l.isGroup,
      isTilemap = l.isTilemap,
      opacity = l.opacity,
    }
    out[#out + 1] = entry
    if l.isGroup then
      serialize_layers(l.layers, out, entry.path)
    end
  end
  return out
end

local function find_layer(spr, spec)
  if not spec then return app.activeLayer or spr.layers[1] end
  local num = tonumber(spec)
  if num and spr.layers[num] then return spr.layers[num] end
  local function walk(layers)
    for _, l in ipairs(layers) do
      if l.name == spec then return l end
      if l.isGroup then
        local found = walk(l.layers)
        if found then return found end
      end
    end
    return nil
  end
  return walk(spr.layers)
end

local function color_to_hex(c)
  return string.format("#%02X%02X%02X%02X", c.red, c.green, c.blue, c.alpha)
end

local function parse_color(spr, val)
  if type(val) == "number" then return val end
  if type(val) == "table" then
    local a = val.a or 255
    if spr.colorMode == ColorMode.INDEXED and a == 0 then
      return spr.transparentColor
    end
    local c = Color{ r = val.r or 0, g = val.g or 0, b = val.b or 0, a = a }
    if spr.colorMode == ColorMode.INDEXED then return c.index
    elseif spr.colorMode == ColorMode.GRAY then return app.pixelColor.graya(c.gray, c.alpha)
    else return app.pixelColor.rgba(c.red, c.green, c.blue, c.alpha) end
  end
  if type(val) == "string" then
    local h = val:gsub("^#", "")
    local r = tonumber(h:sub(1, 2), 16) or 0
    local g = tonumber(h:sub(3, 4), 16) or 0
    local b = tonumber(h:sub(5, 6), 16) or 0
    local a = (#h >= 8) and (tonumber(h:sub(7, 8), 16) or 255) or 255
    if spr.colorMode == ColorMode.INDEXED and a == 0 then
      return spr.transparentColor
    end
    local c = Color{ r = r, g = g, b = b, a = a }
    if spr.colorMode == ColorMode.INDEXED then return c.index
    elseif spr.colorMode == ColorMode.GRAY then return app.pixelColor.graya(c.gray, c.alpha)
    else return app.pixelColor.rgba(c.red, c.green, c.blue, c.alpha) end
  end
  error("Unsupported color value: " .. tostring(val))
end

local function ensure_cel(spr, layer, frame_idx)
  local cel = layer:cel(frame_idx)
  if cel then return cel end
  local img = Image(spr.width, spr.height, spr.colorMode)
  return spr:newCel(layer, frame_idx, img, Point(0, 0))
end

local function put_canvas_pixel(spr, layer, frame_idx, x, y, col)
  local cel = ensure_cel(spr, layer, frame_idx)
  local px = x - cel.position.x
  local py = y - cel.position.y
  local img = cel.image
  if px < 0 or py < 0 or px >= img.width or py >= img.height then
    local min_x = math.min(cel.position.x, x)
    local min_y = math.min(cel.position.y, y)
    local max_x = math.max(cel.position.x + img.width - 1, x)
    local max_y = math.max(cel.position.y + img.height - 1, y)
    local new_img = Image(max_x - min_x + 1, max_y - min_y + 1, spr.colorMode)
    new_img:drawImage(img, Point(cel.position.x - min_x, cel.position.y - min_y))
    cel.position = Point(min_x, min_y)
    cel.image = new_img
    img = new_img
    px = x - cel.position.x
    py = y - cel.position.y
  end
  img:drawPixel(px, py, parse_color(spr, col))
end

local function get_canvas_pixel(spr, layer, frame_idx, x, y)
  local cel = layer:cel(frame_idx)
  if not cel then return 0 end
  local px = x - cel.position.x
  local py = y - cel.position.y
  local img = cel.image
  if px < 0 or py < 0 or px >= img.width or py >= img.height then return 0 end
  return img:getPixel(px, py)
end

local function handle_studio_status()
  local spr = app.activeSprite
  local sel = spr and spr.selection or nil
  return true, {
    instanceId = state.instanceId,
    connectionEpoch = state.connectionEpoch,
    appVersion = tostring(app.version),
    allowRemoteEdit = state.allowRemoteEdit,
    activeSpriteId = spr and (state.instanceId .. ":" .. tostring(spr.id)) or nil,
    activeLayer = app.activeLayer and app.activeLayer.name or nil,
    activeFrame = app.activeFrame and app.activeFrame.frameNumber or nil,
    fgColor = app.fgColor and color_to_hex(app.fgColor) or nil,
    bgColor = app.bgColor and color_to_hex(app.bgColor) or nil,
    selectionBounds = (sel and not sel.isEmpty) and {
      x = sel.bounds.x,
      y = sel.bounds.y,
      w = sel.bounds.width,
      h = sel.bounds.height,
    } or nil,
    sprites = list_sprites(),
  }, nil
end

local function handle_canvas_inspect(req)
  local spr, err = resolve_sprite(req.targetSpriteId)
  if not spr then return false, nil, err end
  local params = req.params or {}
  local frame_idx = params.frame or (app.activeFrame and app.activeFrame.frameNumber) or 1
  if frame_idx < 1 or frame_idx > #spr.frames then
    return false, nil, { code = "BAD_FRAME", message = "Frame index out of range: " .. tostring(frame_idx) }
  end
  local layer = find_layer(spr, params.layer)
  if not layer then
    return false, nil, { code = "BAD_LAYER", message = "Layer not found." }
  end

  local pal = spr.palettes[1]
  local pal_hex = {}
  if pal then
    local n = math.min(#pal, 64)
    for i = 0, n - 1 do
      pal_hex[#pal_hex + 1] = color_to_hex(pal:getColor(i))
    end
  end

  local tags = {}
  for _, t in ipairs(spr.tags) do
    tags[#tags + 1] = { name = t.name, from = t.fromFrame.frameNumber, to = t.toFrame.frameNumber }
  end

  local cel = layer:cel(frame_idx)
  local is_linked = false
  if cel then
    local ok_links, links_val = pcall(function() return cel.links end)
    is_linked = ok_links and links_val ~= nil and #links_val > 0
  end
  local out = {
    sprite = sprite_summary(spr),
    frame = frame_idx,
    layer = layer.name,
    isTilemap = layer.isTilemap,
    isLinked = is_linked,
    celBounds = cel and {
      x = cel.position.x,
      y = cel.position.y,
      w = cel.image.width,
      h = cel.image.height,
    } or nil,
    layers = serialize_layers(spr.layers),
    tags = tags,
    paletteCount = pal and #pal or 0,
    paletteSample = pal_hex,
    fgColor = app.fgColor and color_to_hex(app.fgColor) or nil,
    bgColor = app.bgColor and color_to_hex(app.bgColor) or nil,
    diffBounds = compute_diff_bounds(spr, frame_idx),
  }

  if params.includeGrid and cel and not layer.isTilemap then
    local r = params.region or { x = 0, y = 0, w = spr.width, h = spr.height }
    if r.w <= 32 and r.h <= 32 then
      local legend = {}
      local color_to_char = {}
      local next_char = 2
      local rows = {}
      local overflow = false
      for gy = r.y, r.y + r.h - 1 do
        local row = {}
        for gx = r.x, r.x + r.w - 1 do
          local v = get_canvas_pixel(spr, layer, frame_idx, gx, gy)
          local is_transparent = (spr.colorMode == ColorMode.RGB and app.pixelColor.rgbaA(v) == 0)
            or (spr.colorMode == ColorMode.INDEXED and v == spr.transparentColor)
            or (spr.colorMode == ColorMode.GRAY and app.pixelColor.grayaA(v) == 0)
          if is_transparent then
            row[#row + 1] = "."
          else
            local key
            if spr.colorMode == ColorMode.RGB then
              key = string.format("#%02X%02X%02X%02X",
                app.pixelColor.rgbaR(v), app.pixelColor.rgbaG(v),
                app.pixelColor.rgbaB(v), app.pixelColor.rgbaA(v))
            else
              key = tostring(v)
            end
            local ch = color_to_char[key]
            if not ch then
              if next_char > #GRID_CHARS then
                overflow = true
                ch = "?"
              else
                ch = GRID_CHARS:sub(next_char, next_char)
                next_char = next_char + 1
                color_to_char[key] = ch
                legend[ch] = key
              end
            end
            row[#row + 1] = ch
          end
        end
        rows[#rows + 1] = table.concat(row)
      end
      out.grid = {
        region = r,
        overflow = overflow,
        legend = legend,
        rows = rows,
      }
    else
      out.gridSkipped = "Region exceeds 32x32 limit; use smaller region or exec_lua."
    end
  end

  return true, out, nil
end

local function handle_lua_exec(req)
  local code = req.params and req.params.code
  if type(code) ~= "string" or code == "" then
    return false, nil, { code = "BAD_REQUEST", message = "params.code must be a non-empty string." }
  end

  local spr = nil
  if req.targetSpriteId and req.targetSpriteId ~= "" then
    local err
    spr, err = resolve_sprite(req.targetSpriteId)
    if not spr then return false, nil, err end
  else
    spr = app.activeSprite
  end

  local max_instr = tonumber(req.maxInstructions) or DEFAULT_INSTRUCTIONS
  local env = setmetatable({
    sprite = spr,
    H = H,
    ensureCel = ensure_cel,
    putCanvasPixel = put_canvas_pixel,
    getCanvasPixel = get_canvas_pixel,
    parseColor = parse_color,
    -- Protect default sethook from accidental overwrite inside user script.
    debug = setmetatable({
      sethook = function()
        error("debug.sethook is managed by AI Live Studio budget guard.")
      end,
    }, { __index = debug }),
  }, { __index = _G })

  local chunk, load_err = load(code, "=ai_lua_exec", "t", env)
  if not chunk then
    return false, nil, { code = "LUA_SYNTAX_ERROR", message = tostring(load_err) }
  end

  local start_clock = os.clock()
  local instr_count = 0
  local function budget_hook()
    instr_count = instr_count + HOOK_STEP
    if instr_count > max_instr then
      error("Lua execution budget exceeded (" .. tostring(max_instr) .. " instructions). Override maxInstructions if needed.")
    end
  end

  local run_result = nil
  local tx_name = req.transactionName
  local ok, exec_err = xpcall(function()
    debug.sethook(budget_hook, "", HOOK_STEP)
    if tx_name ~= nil and spr then
      app.transaction(tostring(tx_name), function()
        run_result = chunk()
      end)
    else
      run_result = chunk()
    end
  end, function(e)
    return tostring(e)
  end)
  debug.sethook(nil)

  local elapsed_ms = math.floor((os.clock() - start_clock) * 1000)
  if not ok then
    return false, nil, {
      code = "LUA_RUNTIME_ERROR",
      message = tostring(exec_err),
      partialWritePossible = (tx_name ~= nil),
      elapsedMs = elapsed_ms,
    }
  end

  app.refresh()
  capture_baseline(spr, app.activeFrame and app.activeFrame.frameNumber or 1)
  return true, {
    value = run_result,
    elapsedMs = elapsed_ms,
    transactionName = tx_name,
    activeSpriteId = spr and (state.instanceId .. ":" .. tostring(spr.id)) or nil,
  }, nil
end

local function send_json_on(ws, obj)
  if not ws then return end
  local encoded = json.encode(obj)
  pcall(function() ws:sendText(encoded) end)
end

local function send_json(obj)
  if not state.ws or not state.connected then return end
  send_json_on(state.ws, obj)
end

local function handle_request(req)
  -- Guard against replaying expired requests after modal dialog unblock.
  if req.deadlineMs and (os.time() * 1000 - 1500) > req.deadlineMs then
    send_json({
      type = "response",
      id = req.id,
      ok = false,
      error = { code = "EXPIRED", message = "Request deadline already passed before execution." },
    })
    return
  end

  local tool_ctx = {
    resolve_sprite = resolve_sprite,
    find_layer = find_layer,
    serialize_layers = serialize_layers,
    ensure_cel = ensure_cel,
    parse_color = parse_color,
    color_to_hex = color_to_hex,
    get_runtime_dir = get_runtime_dir,
  }

  local ok, result, err
  local call_ok, call_err = xpcall(function()
    if req.method == "studio.status" then
      ok, result, err = handle_studio_status()
    elseif req.method == "canvas.inspect" then
      ok, result, err = handle_canvas_inspect(req)
    elseif req.method == "pixel.lint" then
      ok, result, err = core_tools.pixel_lint(tool_ctx, req)
    elseif req.method == "canvas.snapshot" then
      ok, result, err = preserving_site(function() return core_tools.canvas_snapshot(tool_ctx, req) end)
    elseif req.method == "export.sheet" then
      ok, result, err = preserving_site(function() return core_tools.export_sheet(tool_ctx, req) end)
    elseif req.method == "snapshot.manage" or req.method == "draw.pixels" or req.method == "palette.manage" or req.method == "layer.manage" or req.method == "frame.manage" or req.method == "lua.exec" then
      if not state.allowRemoteEdit then
        ok, result, err = false, nil, {
          code = "REMOTE_EDIT_DISABLED",
          message = "Remote editing is disabled in Aseprite.",
        }
      elseif req.method == "snapshot.manage" then
        ok, result, err = core_tools.snapshot_manage(tool_ctx, req)
      elseif req.method == "draw.pixels" then
        ok, result, err = core_tools.draw_pixels(tool_ctx, req)
        if ok then
          local s = resolve_sprite(req.targetSpriteId)
          capture_baseline(s, (req.params and req.params.frame) or (app.activeFrame and app.activeFrame.frameNumber) or 1)
        end
      elseif req.method == "palette.manage" then
        ok, result, err = core_tools.palette_manage(tool_ctx, req)
      elseif req.method == "layer.manage" then
        ok, result, err = preserving_site(function() return core_tools.layer_manage(tool_ctx, req) end)
      elseif req.method == "frame.manage" then
        ok, result, err = preserving_site(function() return core_tools.frame_manage(tool_ctx, req) end)
      elseif req.method == "lua.exec" then
        ok, result, err = handle_lua_exec(req)
      end
    else
      ok, result, err = false, nil, {
        code = "NOT_IMPLEMENTED",
        message = "Method not implemented: " .. tostring(req.method),
      }
    end
  end, function(e)
    return debug.traceback(tostring(e), 2)
  end)

  if not call_ok then
    log_ext("handle_request CRASH in " .. tostring(req.method) .. ": " .. tostring(call_err))
    ok = false
    result = nil
    err = { code = "INTERNAL_LUA_ERROR", message = tostring(call_err) }
  end

  send_json({
    type = "response",
    id = req.id,
    ok = ok,
    result = result,
    error = err,
  })
end

local function disconnect_ws()
  state.connected = false
  if state.ws then
    local old = state.ws
    state.ws = nil
    pcall(function() old:close() end)
  end
end

local function connect_ws()
  -- Re-entrancy guard: Aseprite's modal script-security dialog pumps Timer events
  -- from inside ws:connect() (pebbly issue #16 -> C stack overflow).
  if state.inConnect then
    log_ext("connect_ws: skipped re-entrant call")
    return
  end
  local session = read_session()
  if not session then
    state.lastError = "未检测到 Bridge session.json（请先启动 MCP 服务）"
    log_ext("connect_ws: no session.json at " .. get_session_path())
    return
  end
  state.session = session
  state.inConnect = true
  state.wsGeneration = state.wsGeneration + 1
  local gen = state.wsGeneration
  disconnect_ws()

  local url = string.format("ws://%s:%d", session.wsHost or "127.0.0.1", session.wsPort)
  log_ext("connect_ws: connecting to " .. url .. " (gen=" .. tostring(gen) .. ")")
  local ws
  ws = WebSocket{
    url = url,
    deflate = false,
    onreceive = function(mt, data)
      if gen ~= state.wsGeneration then return end
      if mt == WebSocketMessageType.OPEN then
        log_ext("ws OPEN (gen=" .. tostring(gen) .. ")")
        -- Always re-bind state.ws to this live socket before sending hello
        -- (Aseprite may emit CLOSE then immediately OPEN on the same object).
        state.ws = ws
        state.connected = true
        state.reconnectTicks = 0
        state.lastError = ""
        send_json_on(ws, {
          type = "hello",
          token = session.token,
          clientInstanceId = state.instanceId,
          appVersion = tostring(app.version),
          allowRemoteEdit = state.allowRemoteEdit,
        })
      elseif mt == WebSocketMessageType.TEXT then
        local ok, msg = pcall(json.decode, data)
        if not ok or type(msg) ~= "table" then return end
        if msg.type == "welcome" then
          log_ext("ws WELCOME epoch=" .. tostring(msg.connectionEpoch))
          state.connectionEpoch = msg.connectionEpoch or (state.connectionEpoch + 1)
          -- Clear in-memory diff baselines on every new connection epoch.
          state.baselines = {}
        elseif msg.type == "request" then
          handle_request(msg)
        end
      elseif mt == WebSocketMessageType.CLOSE then
        log_ext("ws CLOSE (gen=" .. tostring(gen) .. ") data=" .. tostring(data))
        if state.ws == ws then
          state.connected = false
          state.ws = nil
          state.nextReconnectAt = os.time() + 1
        end
      else
        log_ext("ws event mt=" .. tostring(mt) .. " data=" .. tostring(data))
      end
    end,
  }
  state.ws = ws
  local ok_conn, err_conn = pcall(function() ws:connect() end)
  state.inConnect = false
  if not ok_conn then
    log_ext("ws:connect error: " .. tostring(err_conn))
  end
end

local function start_timer()
  if state.timer then
    pcall(function() state.timer:stop() end)
  end
  state.timer = Timer{
    interval = 1.0,
    ontick = function()
      if state.connected then
        state.heartbeatTick = state.heartbeatTick + 1
        if state.heartbeatTick >= 5 then
          state.heartbeatTick = 0
          send_json({
            type = "heartbeat",
            allowRemoteEdit = state.allowRemoteEdit,
          })
        end
      else
        local now = os.time()
        if now >= state.nextReconnectAt then
          local delay = math.min(10, 1 + state.reconnectTicks * 2)
          state.nextReconnectAt = now + delay
          state.reconnectTicks = state.reconnectTicks + 1
          connect_ws()
        end
      end
    end,
  }
  state.timer:start()
end

local function show_control_panel()
  local dlg = Dialog{ title = "AI 实时控制面板 (AI Live Studio)" }
  dlg:label{ text = "连接状态：" .. (state.connected and "已连接" or "未连接") }
  dlg:label{ text = "实例 ID：" .. state.instanceId }
  if state.lastError ~= "" then
    dlg:label{ text = "提示：" .. state.lastError }
  end
  dlg:check{
    id = "allowRemote",
    text = "允许 AI 远程实时编辑画布",
    selected = state.allowRemoteEdit,
    onclick = function()
      state.allowRemoteEdit = dlg.data.allowRemote
      if state.connected then
        send_json({ type = "heartbeat", allowRemoteEdit = state.allowRemoteEdit })
      end
    end,
  }
  dlg:button{
    text = "立即重连",
    onclick = function()
      state.nextReconnectAt = 0
      state.reconnectTicks = 0
      connect_ws()
    end,
  }
  dlg:button{ text = "关闭" }
  dlg:show()
end

local function shutdown()
  if state.timer then
    pcall(function() state.timer:stop() end)
    state.timer = nil
  end
  disconnect_ws()
end

_G.__ASEPRITE_AI_LIVE_STUDIO__ = {
  shutdown = shutdown,
  state = state,
}

function init(plugin)
  log_ext("init(plugin) called")
  plugin:newCommand{
    id = "ai_live_studio_panel",
    title = "AI 实时控制面板 (AI Live Studio)",
    group = "file_scripts",
    onclick = show_control_panel,
  }
  -- Auto-connect silently in the background.
  connect_ws()
  start_timer()
end

function exit(plugin)
  shutdown()
end
