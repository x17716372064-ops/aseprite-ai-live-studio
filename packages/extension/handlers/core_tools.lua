-- Aseprite AI Live Studio — Phase 2/3 Lua Tool Handlers
-- Provides: draw.pixels, pixel.lint, palette.manage, layer.manage, frame.manage,
--           canvas.snapshot, snapshot.manage, export.sheet

local M = {}

local function clamp(v, lo, hi)
  if v < lo then return lo end
  if v > hi then return hi end
  return v
end

local function is_transparent_pixel(spr, val)
  if spr.colorMode == ColorMode.RGB then
    return app.pixelColor.rgbaA(val) == 0
  elseif spr.colorMode == ColorMode.INDEXED then
    return val == spr.transparentColor
  elseif spr.colorMode == ColorMode.GRAY then
    return app.pixelColor.grayaA(val) == 0
  end
  return val == 0
end

local function pixel_to_hex(spr, val)
  if spr.colorMode == ColorMode.RGB then
    return string.format("#%02X%02X%02X%02X",
      app.pixelColor.rgbaR(val), app.pixelColor.rgbaG(val),
      app.pixelColor.rgbaB(val), app.pixelColor.rgbaA(val))
  elseif spr.colorMode == ColorMode.INDEXED then
    local pal = spr.palettes[1]
    if pal and val >= 0 and val < #pal then
      local c = pal:getColor(val)
      return string.format("#%02X%02X%02X%02X", c.red, c.green, c.blue, c.alpha)
    end
    return tostring(val)
  elseif spr.colorMode == ColorMode.GRAY then
    local g = app.pixelColor.grayaV(val)
    local a = app.pixelColor.grayaA(val)
    return string.format("#%02X%02X%02X%02X", g, g, g, a)
  end
  return tostring(val)
end

local function draw_line_pts(pts, x0, y0, x1, y1, col)
  local dx = math.abs(x1 - x0)
  local dy = -math.abs(y1 - y0)
  local sx = x0 < x1 and 1 or -1
  local sy = y0 < y1 and 1 or -1
  local err = dx + dy
  local x, y = x0, y0
  while true do
    pts[#pts + 1] = { x = x, y = y, color = col }
    if x == x1 and y == y1 then break end
    local e2 = 2 * err
    if e2 >= dy then err = err + dy; x = x + sx end
    if e2 <= dx then err = err + dx; y = y + sy end
  end
end

local function draw_rect_pts(pts, x, y, w, h, col, fill)
  for ry = y, y + h - 1 do
    for rx = x, x + w - 1 do
      if fill or rx == x or rx == x + w - 1 or ry == y or ry == y + h - 1 then
        pts[#pts + 1] = { x = rx, y = ry, color = col }
      end
    end
  end
end

local function draw_ellipse_pts(pts, cx, cy, rx, ry, col, fill)
  if rx <= 0 or ry <= 0 then
    pts[#pts + 1] = { x = cx, y = cy, color = col }
    return
  end
  for dy = -ry, ry do
    for dx = -rx, rx do
      local nx = dx / rx
      local ny = dy / ry
      local d = nx * nx + ny * ny
      if fill then
        if d <= 1.0 then pts[#pts + 1] = { x = cx + dx, y = cy + dy, color = col } end
      else
        if d <= 1.08 and d >= 0.72 then
          pts[#pts + 1] = { x = cx + dx, y = cy + dy, color = col }
        end
      end
    end
  end
end

local function draw_iso_tile_pts(pts, cx, cy, tw, th, col, fill)
  local hw = math.floor(tw / 2)
  local hh = math.floor(th / 2)
  if fill then
    for dy = -hh, hh do
      local span = math.floor(hw * (1 - math.abs(dy) / math.max(1, hh)))
      for dx = -span, span do
        pts[#pts + 1] = { x = cx + dx, y = cy + dy, color = col }
      end
    end
  else
    draw_line_pts(pts, cx, cy - hh, cx + hw, cy, col)
    draw_line_pts(pts, cx + hw, cy, cx, cy + hh, col)
    draw_line_pts(pts, cx, cy + hh, cx - hw, cy, col)
    draw_line_pts(pts, cx - hw, cy, cx, cy - hh, col)
  end
end

function M.draw_pixels(ctx, req)
  local spr, err = ctx.resolve_sprite(req.targetSpriteId)
  if not spr then return false, nil, err end
  local params = req.params or {}
  local frame_idx = params.frame or (app.activeFrame and app.activeFrame.frameNumber) or 1
  if frame_idx < 1 or frame_idx > #spr.frames then
    return false, nil, { code = "BAD_FRAME", message = "Frame out of range: " .. tostring(frame_idx) }
  end
  local layer = ctx.find_layer(spr, params.layer)
  if not layer then
    return false, nil, { code = "BAD_LAYER", message = "Layer not found." }
  end
  if layer.isGroup or layer.isTilemap then
    return false, nil, { code = "UNSUPPORTED_LAYER", message = "Layer cannot receive pixel writes directly." }
  end

  -- Pre-validate & materialize all edits BEFORE entering app.transaction.
  local ops = {}
  local parse_ok, parse_err = pcall(function()
    if type(params.pixels) == "table" then
      for _, p in ipairs(params.pixels) do
        local px = assert(tonumber(p.x or p[1]), "pixel.x required")
        local py = assert(tonumber(p.y or p[2]), "pixel.y required")
        local col = p.color ~= nil and p.color or p[3]
        if col == nil then error("pixel.color required") end
        ops[#ops + 1] = { x = math.floor(px), y = math.floor(py), encoded = ctx.parse_color(spr, col) }
      end
    end

    if type(params.grid) == "table" and type(params.grid.rows) == "table" then
      local ox = math.floor(tonumber(params.grid.x) or 0)
      local oy = math.floor(tonumber(params.grid.y) or 0)
      local legend = params.grid.legend or {}
      local clear_char = params.grid.transparentChar or "."
      local encoded_legend = {}
      for ch, hex in pairs(legend) do
        encoded_legend[ch] = ctx.parse_color(spr, hex)
      end
      for ry, row in ipairs(params.grid.rows) do
        for rx = 1, #row do
          local ch = row:sub(rx, rx)
          if ch == clear_char then
            if params.grid.overwriteTransparent then
              local clear_val = (spr.colorMode == ColorMode.INDEXED) and spr.transparentColor or 0
              ops[#ops + 1] = { x = ox + rx - 1, y = oy + ry - 1, encoded = clear_val }
            end
          elseif encoded_legend[ch] ~= nil then
            ops[#ops + 1] = { x = ox + rx - 1, y = oy + ry - 1, encoded = encoded_legend[ch] }
          else
            error("Unknown grid char '" .. ch .. "' at row " .. tostring(ry) .. " col " .. tostring(rx))
          end
        end
      end
    end

    if type(params.shapes) == "table" then
      local raw_pts = {}
      for _, s in ipairs(params.shapes) do
        local t = s.type
        local col = s.color or "#FFFFFFFF"
        if t == "line" then
          draw_line_pts(raw_pts, math.floor(s.x0), math.floor(s.y0), math.floor(s.x1), math.floor(s.y1), col)
        elseif t == "rect" then
          draw_rect_pts(raw_pts, math.floor(s.x), math.floor(s.y), math.floor(s.w), math.floor(s.h), col, s.fill == true)
        elseif t == "ellipse" then
          draw_ellipse_pts(raw_pts, math.floor(s.cx), math.floor(s.cy), math.floor(s.rx), math.floor(s.ry), col, s.fill == true)
        elseif t == "iso_tile" then
          draw_iso_tile_pts(raw_pts, math.floor(s.cx), math.floor(s.cy), math.floor(s.w or 16), math.floor(s.h or 8), col, s.fill == true)
        else
          error("Unsupported shape type: " .. tostring(t))
        end
      end
      for _, p in ipairs(raw_pts) do
        ops[#ops + 1] = { x = p.x, y = p.y, encoded = ctx.parse_color(spr, p.color) }
      end
    end
  end)

  if not parse_ok then
    return false, nil, { code = "BAD_REQUEST", message = tostring(parse_err) }
  end

  if #ops == 0 then
    return true, { written = 0, layer = layer.name, frame = frame_idx, elapsedMs = 0 }, nil
  end

  local t0 = os.clock()
  local tx_name = req.transactionName or "AI Draw Pixels"
  local min_x, min_y, max_x, max_y = 1e9, 1e9, -1e9, -1e9

  app.transaction(tostring(tx_name), function()
    local cel = ctx.ensure_cel(spr, layer, frame_idx)
    local img = cel.image
    for _, op in ipairs(ops) do
      if op.x < min_x then min_x = op.x end
      if op.y < min_y then min_y = op.y end
      if op.x > max_x then max_x = op.x end
      if op.y > max_y then max_y = op.y end
    end
    local cx0 = math.min(cel.position.x, min_x)
    local cy0 = math.min(cel.position.y, min_y)
    local cx1 = math.max(cel.position.x + img.width - 1, max_x)
    local cy1 = math.max(cel.position.y + img.height - 1, max_y)
    if cx0 < cel.position.x or cy0 < cel.position.y or cx1 >= cel.position.x + img.width or cy1 >= cel.position.y + img.height then
      local new_img = Image(cx1 - cx0 + 1, cy1 - cy0 + 1, spr.colorMode)
      new_img:drawImage(img, Point(cel.position.x - cx0, cel.position.y - cy0))
      cel.position = Point(cx0, cy0)
      cel.image = new_img
      img = new_img
    end
    local ox, oy = cel.position.x, cel.position.y
    for _, op in ipairs(ops) do
      img:drawPixel(op.x - ox, op.y - oy, op.encoded)
    end
  end)

  app.refresh()
  local elapsed_ms = math.floor((os.clock() - t0) * 1000)
  return true, {
    written = #ops,
    layer = layer.name,
    frame = frame_idx,
    bounds = { x = min_x, y = min_y, w = max_x - min_x + 1, h = max_y - min_y + 1 },
    transactionName = tx_name,
    elapsedMs = elapsed_ms,
  }, nil
end

function M.pixel_lint(ctx, req)
  local spr, err = ctx.resolve_sprite(req.targetSpriteId)
  if not spr then return false, nil, err end
  local params = req.params or {}
  local frame_idx = params.frame or (app.activeFrame and app.activeFrame.frameNumber) or 1
  local layer = ctx.find_layer(spr, params.layer)
  if not layer then return false, nil, { code = "BAD_LAYER", message = "Layer not found." } end
  local cel = layer:cel(frame_idx)
  if not cel then
    return true, { orphanCount = 0, offPaletteCount = 0, uniqueColors = 0, orphans = {}, offPalette = {} }, nil
  end

  local pal = spr.palettes[1]
  local pal_set = {}
  if pal then
    for i = 0, #pal - 1 do
      local c = pal:getColor(i)
      local hex = string.format("#%02X%02X%02X%02X", c.red, c.green, c.blue, c.alpha)
      pal_set[hex] = true
    end
  end

  local img = cel.image
  local ox, oy = cel.position.x, cel.position.y
  local orphans = {}
  local off_pal = {}
  local doubles = {}
  local orphan_count = 0
  local off_pal_count = 0
  local doubles_count = 0
  local seen_colors = {}
  local color_counts = {}
  local unique_count = 0

  local function solid(x, y)
    if x < 0 or y < 0 or x >= img.width or y >= img.height then return false end
    return not is_transparent_pixel(spr, img:getPixel(x, y))
  end

  for y = 0, img.height - 1 do
    for x = 0, img.width - 1 do
      local v = img:getPixel(x, y)
      if not is_transparent_pixel(spr, v) then
        local hex = pixel_to_hex(spr, v)
        color_counts[hex] = (color_counts[hex] or 0) + 1
        if not seen_colors[hex] then
          seen_colors[hex] = true
          unique_count = unique_count + 1
        end
        if pal and not pal_set[hex] then
          off_pal_count = off_pal_count + 1
          if #off_pal < 50 then
            off_pal[#off_pal + 1] = { x = x + ox, y = y + oy, color = hex }
          end
        end
        -- Check 4-neighbor connectivity for isolated orphan pixels.
        local l = solid(x - 1, y)
        local r = solid(x + 1, y)
        local u = solid(x, y - 1)
        local d = solid(x, y + 1)
        local neighbors = (l and 1 or 0) + (r and 1 or 0) + (u and 1 or 0) + (d and 1 or 0)
        if neighbors == 0 then
          orphan_count = orphan_count + 1
          if #orphans < 50 then
            orphans[#orphans + 1] = { x = x + ox, y = y + oy, color = hex }
          end
        end
        -- L-corner "double" heuristic: solid pixel on a diagonal edge with two adjacent solid neighbors and empty opposite diagonal.
        if (l and u and not r and not d and not solid(x + 1, y + 1)) or
           (r and u and not l and not d and not solid(x - 1, y + 1)) or
           (l and d and not r and not u and not solid(x + 1, y - 1)) or
           (r and d and not l and not u and not solid(x - 1, y - 1)) then
          doubles_count = doubles_count + 1
          if #doubles < 50 then
            doubles[#doubles + 1] = { x = x + ox, y = y + oy }
          end
        end
      end
    end
  end

  local histogram = {}
  for hex, cnt in pairs(color_counts) do
    histogram[#histogram + 1] = { color = hex, count = cnt }
  end
  table.sort(histogram, function(a, b) return a.count > b.count end)
  local top_hist = {}
  for i = 1, math.min(16, #histogram) do top_hist[i] = histogram[i] end

  return true, {
    layer = layer.name,
    frame = frame_idx,
    uniqueColors = unique_count,
    orphanCount = orphan_count,
    offPaletteCount = off_pal_count,
    doublesCount = doubles_count,
    orphans = orphans,
    offPalette = off_pal,
    doubles = doubles,
    histogram = top_hist,
  }, nil
end

function M.palette_manage(ctx, req)
  local spr, err = ctx.resolve_sprite(req.targetSpriteId)
  if not spr then return false, nil, err end
  local params = req.params or {}
  local action = params.action or "get"
  local pal = spr.palettes[1]

  if action == "get" then
    local colors = {}
    if pal then
      for i = 0, #pal - 1 do
        colors[#colors + 1] = { index = i, hex = ctx.color_to_hex(pal:getColor(i)) }
      end
    end
    return true, { count = #colors, colors = colors }, nil
  elseif action == "set" then
    if type(params.colors) ~= "table" or #params.colors == 0 then
      return false, nil, { code = "BAD_REQUEST", message = "params.colors array required." }
    end
    app.transaction(req.transactionName or "AI Set Palette", function()
      local new_pal = Palette(#params.colors)
      for i, hex in ipairs(params.colors) do
        local h = tostring(hex):gsub("^#", "")
        new_pal:setColor(i - 1, Color{
          r = tonumber(h:sub(1, 2), 16) or 0,
          g = tonumber(h:sub(3, 4), 16) or 0,
          b = tonumber(h:sub(5, 6), 16) or 0,
          a = (#h >= 8) and (tonumber(h:sub(7, 8), 16) or 255) or 255,
        })
      end
      spr:setPalette(new_pal)
    end)
    app.refresh()
    return true, { count = #params.colors }, nil
  elseif action == "set_color" then
    local idx = tonumber(params.index)
    if not idx or not params.color then
      return false, nil, { code = "BAD_REQUEST", message = "params.index and params.color required." }
    end
    app.transaction(req.transactionName or "AI Update Palette Color", function()
      if idx >= #pal then pal:resize(idx + 1) end
      local h = tostring(params.color):gsub("^#", "")
      pal:setColor(idx, Color{
        r = tonumber(h:sub(1, 2), 16) or 0,
        g = tonumber(h:sub(3, 4), 16) or 0,
        b = tonumber(h:sub(5, 6), 16) or 0,
        a = (#h >= 8) and (tonumber(h:sub(7, 8), 16) or 255) or 255,
      })
    end)
    app.refresh()
    return true, { index = idx, color = params.color }, nil
  end

  return false, nil, { code = "BAD_ACTION", message = "Unsupported palette action: " .. tostring(action) }
end

local function blend_mode_from_str(name)
  if not name then return nil end
  local k = tostring(name):lower()
  local map = {
    normal = BlendMode.NORMAL,
    multiply = BlendMode.MULTIPLY,
    screen = BlendMode.SCREEN,
    overlay = BlendMode.OVERLAY,
    darken = BlendMode.DARKEN,
    lighten = BlendMode.LIGHTEN,
    color_dodge = BlendMode.COLOR_DODGE,
    color_burn = BlendMode.COLOR_BURN,
    hard_light = BlendMode.HARD_LIGHT,
    soft_light = BlendMode.SOFT_LIGHT,
    difference = BlendMode.DIFFERENCE,
    exclusion = BlendMode.EXCLUSION,
    addition = BlendMode.ADDITION,
    subtract = BlendMode.SUBTRACT,
    divide = BlendMode.DIVIDE,
  }
  return map[k]
end

local function sanitize_key(s)
  return tostring(s or "default"):gsub("[^%w%-_]", "_"):sub(1, 48)
end

local function sprite_snapshot_dir(ctx, spr)
  local base = app.fs.joinPath(ctx.get_runtime_dir(), "snapshots")
  local doc_key = (spr.filename and spr.filename ~= "") and sanitize_key(spr.filename:lower()) or ("unsaved_" .. tostring(spr.id))
  local dir = app.fs.joinPath(base, doc_key)
  app.fs.makeAllDirectories(dir)
  return dir
end

function M.layer_manage(ctx, req)
  local spr, err = ctx.resolve_sprite(req.targetSpriteId)
  if not spr then return false, nil, err end
  local params = req.params or {}
  local action = params.action or "list"

  if action == "list" then
    return true, { layers = ctx.serialize_layers(spr.layers) }, nil
  elseif action == "create" then
    local name = tostring(params.name or ("Layer " .. tostring(#spr.layers + 1)))
    local is_tilemap = params.tilemap == true
    local created_layer = nil
    app.transaction(req.transactionName or "AI Create Layer", function()
      local l
      if is_tilemap then
        app.activeSprite = spr
        app.command.NewLayer{ tilemap = true, name = name }
        l = app.activeLayer
      else
        l = spr:newLayer()
      end
      l.name = name
      if params.opacity ~= nil then l.opacity = clamp(math.floor(tonumber(params.opacity)), 0, 255) end
      if params.visible ~= nil then l.isVisible = (params.visible == true) end
      local bm = blend_mode_from_str(params.blendMode)
      if bm then l.blendMode = bm end
      app.activeLayer = l
      created_layer = l
    end)
    app.refresh()
    return true, {
      name = name,
      isTilemap = created_layer and created_layer.isTilemap or false,
      layers = ctx.serialize_layers(spr.layers),
    }, nil
  elseif action == "rename" then
    local l = ctx.find_layer(spr, params.layer)
    if not l then return false, nil, { code = "BAD_LAYER", message = "Layer not found." } end
    app.transaction(req.transactionName or "AI Rename Layer", function()
      l.name = tostring(params.newName or l.name)
    end)
    app.refresh()
    return true, { name = l.name }, nil
  elseif action == "update" then
    local l = ctx.find_layer(spr, params.layer)
    if not l then return false, nil, { code = "BAD_LAYER", message = "Layer not found." } end
    app.transaction(req.transactionName or "AI Update Layer", function()
      if params.visible ~= nil then l.isVisible = (params.visible == true) end
      if params.opacity ~= nil then l.opacity = clamp(math.floor(tonumber(params.opacity)), 0, 255) end
      if params.editable ~= nil then l.isEditable = (params.editable == true) end
      local bm = blend_mode_from_str(params.blendMode)
      if bm then l.blendMode = bm end
    end)
    app.refresh()
    return true, { name = l.name, isVisible = l.isVisible, opacity = l.opacity }, nil
  elseif action == "delete" then
    local l = ctx.find_layer(spr, params.layer)
    if not l then return false, nil, { code = "BAD_LAYER", message = "Layer not found." } end
    local old_name = l.name
    app.transaction(req.transactionName or "AI Delete Layer", function()
      spr:deleteLayer(l)
    end)
    app.refresh()
    return true, { deleted = old_name, layers = ctx.serialize_layers(spr.layers) }, nil
  end

  return false, nil, { code = "BAD_ACTION", message = "Unsupported layer action: " .. tostring(action) }
end

function M.frame_manage(ctx, req)
  local spr, err = ctx.resolve_sprite(req.targetSpriteId)
  if not spr then return false, nil, err end
  local params = req.params or {}
  local action = params.action or "list"

  if action == "list" then
    local frames = {}
    for i, f in ipairs(spr.frames) do
      frames[#frames + 1] = { index = i, durationMs = math.floor(f.duration * 1000 + 0.5) }
    end
    local tags = {}
    for _, t in ipairs(spr.tags) do
      tags[#tags + 1] = { name = t.name, from = t.fromFrame.frameNumber, to = t.toFrame.frameNumber }
    end
    return true, { frameCount = #frames, frames = frames, tags = tags }, nil
  elseif action == "add" then
    local count = clamp(math.floor(tonumber(params.count) or 1), 1, 100)
    local copy_from = params.duplicate == true
    app.transaction(req.transactionName or "AI Add Frames", function()
      for _ = 1, count do
        local f = copy_from and spr:newFrame(spr.frames[#spr.frames]) or spr:newEmptyFrame(#spr.frames + 1)
        if params.durationMs then f.duration = tonumber(params.durationMs) / 1000.0 end
      end
    end)
    app.refresh()
    return true, { frameCount = #spr.frames }, nil
  elseif action == "set_duration" then
    local idx = tonumber(params.frame) or 1
    if idx < 1 or idx > #spr.frames then
      return false, nil, { code = "BAD_FRAME", message = "Frame out of range." }
    end
    app.transaction(req.transactionName or "AI Set Frame Duration", function()
      spr.frames[idx].duration = (tonumber(params.durationMs) or 100) / 1000.0
    end)
    return true, { frame = idx, durationMs = math.floor(spr.frames[idx].duration * 1000 + 0.5) }, nil
  elseif action == "delete" then
    local idx = tonumber(params.frame)
    if not idx or idx < 1 or idx > #spr.frames then
      return false, nil, { code = "BAD_FRAME", message = "Frame out of range." }
    end
    if #spr.frames <= 1 then
      return false, nil, { code = "BAD_REQUEST", message = "Cannot delete the only frame." }
    end
    app.transaction(req.transactionName or "AI Delete Frame", function()
      spr:deleteFrame(idx)
    end)
    app.refresh()
    return true, { frameCount = #spr.frames }, nil
  elseif action == "add_tag" then
    local name = tostring(params.name or "anim")
    local from_f = clamp(math.floor(tonumber(params.from) or 1), 1, #spr.frames)
    local to_f = clamp(math.floor(tonumber(params.to) or from_f), from_f, #spr.frames)
    app.transaction(req.transactionName or "AI Add Tag", function()
      local t = spr:newTag(from_f, to_f)
      t.name = name
    end)
    return true, { name = name, from = from_f, to = to_f }, nil
  elseif action == "onion_skin" then
    local enabled = params.enabled == true
    local ok_cmd = pcall(function()
      app.preferences.document(spr).onionskin.active = enabled
    end)
    if not ok_cmd then
      pcall(function() app.command.ShowOnionSkin() end)
    end
    app.refresh()
    return true, { onionSkin = enabled }, nil
  end

  return false, nil, { code = "BAD_ACTION", message = "Unsupported frame action: " .. tostring(action) }
end

function M.snapshot_manage(ctx, req)
  local spr, err = ctx.resolve_sprite(req.targetSpriteId)
  if not spr then return false, nil, err end
  local params = req.params or {}
  local action = params.action or "list"
  local dir = sprite_snapshot_dir(ctx, spr)

  if action == "save" then
    local name = sanitize_key(params.name or ("snap_" .. tostring(os.time())))
    local snap_path = app.fs.joinPath(dir, name .. ".aseprite")
    -- saveCopyAs must run OUTSIDE app.transaction to avoid lock/dirty issues.
    spr:saveCopyAs(snap_path)
    return true, {
      name = name,
      path = snap_path,
      frameCount = #spr.frames,
      savedAt = os.date("%Y-%m-%dT%H:%M:%S"),
    }, nil
  elseif action == "list" then
    local items = {}
    local files = app.fs.listFiles(dir)
    for _, f in ipairs(files) do
      if f:sub(-9) == ".aseprite" then
        local full = app.fs.joinPath(dir, f)
        items[#items + 1] = {
          name = f:sub(1, -10),
          path = full,
          sizeBytes = app.fs.fileSize(full),
        }
      end
    end
    return true, { dir = dir, count = #items, snapshots = items }, nil
  elseif action == "delete" then
    local name = sanitize_key(params.name)
    local snap_path = app.fs.joinPath(dir, name .. ".aseprite")
    if not app.fs.isFile(snap_path) then
      return false, nil, { code = "SNAPSHOT_NOT_FOUND", message = "Snapshot not found: " .. name }
    end
    os.remove(snap_path)
    return true, { deleted = name }, nil
  elseif action == "restore" then
    local name = sanitize_key(params.name)
    local snap_path = app.fs.joinPath(dir, name .. ".aseprite")
    if not app.fs.isFile(snap_path) then
      return false, nil, { code = "SNAPSHOT_NOT_FOUND", message = "Snapshot not found: " .. name }
    end
    local restored = app.open(snap_path)
    return true, {
      restored = name,
      openedAsSpriteId = restored and restored.id or nil,
      path = snap_path,
    }, nil
  end

  return false, nil, { code = "BAD_ACTION", message = "Unsupported snapshot action: " .. tostring(action) }
end

function M.canvas_snapshot(ctx, req)
  local spr, err = ctx.resolve_sprite(req.targetSpriteId)
  if not spr then return false, nil, err end
  local params = req.params or {}
  local scale = clamp(math.floor(tonumber(params.scale) or 8), 1, 32)
  local frame_idx = clamp(math.floor(tonumber(params.frame) or (app.activeFrame and app.activeFrame.frameNumber) or 1), 1, #spr.frames)

  local out_dir = app.fs.joinPath(ctx.get_runtime_dir(), "previews")
  app.fs.makeAllDirectories(out_dir)
  local out_path = app.fs.joinPath(out_dir, "preview_" .. tostring(spr.id) .. "_" .. tostring(os.time()) .. "_" .. tostring(math.random(100, 999)) .. ".png")

  local flat
  local mode = "single"

  -- Side-by-side Before/After comparison with a saved named snapshot.
  if type(params.compareSnapshot) == "string" and params.compareSnapshot ~= "" then
    local snap_dir = sprite_snapshot_dir(ctx, spr)
    local snap_path = app.fs.joinPath(snap_dir, sanitize_key(params.compareSnapshot) .. ".aseprite")
    if not app.fs.isFile(snap_path) then
      return false, nil, { code = "SNAPSHOT_NOT_FOUND", message = "Snapshot not found: " .. tostring(params.compareSnapshot) }
    end
    local prev_spr = Sprite{ fromFile = snap_path }
    local ok_cmp, cmp_err = pcall(function()
      local gap = 2
      local w = prev_spr.width + gap + spr.width
      local h = math.max(prev_spr.height, spr.height)
      flat = Image(w, h, ColorMode.RGB)
      local left_img = Image(prev_spr.width, prev_spr.height, ColorMode.RGB)
      left_img:drawSprite(prev_spr, clamp(frame_idx, 1, #prev_spr.frames))
      local right_img = Image(spr.width, spr.height, ColorMode.RGB)
      right_img:drawSprite(spr, frame_idx)
      flat:drawImage(left_img, Point(0, 0))
      flat:drawImage(right_img, Point(prev_spr.width + gap, 0))
    end)
    pcall(function() prev_spr:close() end)
    if not ok_cmp then
      return false, nil, { code = "COMPARE_FAILED", message = tostring(cmp_err) }
    end
    mode = "compare_snapshot"
  -- Contact sheet across multiple frames.
  elseif type(params.frames) == "table" and #params.frames > 1 then
    local gap = 2
    local count = math.min(#params.frames, 12)
    flat = Image(spr.width * count + gap * (count - 1), spr.height, ColorMode.RGB)
    for i = 1, count do
      local fi = clamp(math.floor(tonumber(params.frames[i]) or 1), 1, #spr.frames)
      local fimg = Image(spr.width, spr.height, ColorMode.RGB)
      fimg:drawSprite(spr, fi)
      flat:drawImage(fimg, Point((i - 1) * (spr.width + gap), 0))
    end
    mode = "contact_sheet"
  else
    flat = Image(spr.width, spr.height, ColorMode.RGB)
    flat:drawSprite(spr, frame_idx)
  end

  if scale > 1 then
    flat:resize(flat.width * scale, flat.height * scale)
  end
  flat:saveAs(out_path)

  return true, {
    mode = mode,
    path = out_path,
    width = flat.width,
    height = flat.height,
    scale = scale,
    frame = frame_idx,
  }, nil
end

function M.export_sheet(ctx, req)
  local spr, err = ctx.resolve_sprite(req.targetSpriteId)
  if not spr then return false, nil, err end
  local params = req.params or {}
  local out_dir = app.fs.joinPath(ctx.get_runtime_dir(), "exports")
  app.fs.makeAllDirectories(out_dir)
  local stamp = tostring(os.time()) .. "_" .. tostring(math.random(100, 999))
  local tmp_png = app.fs.joinPath(out_dir, "sheet_" .. stamp .. ".png")
  local tmp_json = app.fs.joinPath(out_dir, "sheet_" .. stamp .. ".json")

  local fmt = params.format == "array" and SpriteSheetDataFormat.JSON_ARRAY or SpriteSheetDataFormat.JSON_HASH
  local restore_alert = nil
  pcall(function()
    restore_alert = app.preferences.gif.show_alert
    app.preferences.gif.show_alert = false
  end)
  local ok_exp, exp_err = pcall(function()
    -- ExportSpriteSheet always exports app.activeSprite, so switch explicitly (restored by preserving_site).
    app.activeSprite = spr
    app.command.ExportSpriteSheet{
      ui = false,
      askOverwrite = false,
      type = SpriteSheetType.HORIZONTAL,
      textureFilename = tmp_png,
      dataFilename = tmp_json,
      dataFormat = fmt,
      listLayers = true,
      listTags = true,
      listSlices = true,
    }
  end)
  if restore_alert ~= nil then
    pcall(function() app.preferences.gif.show_alert = restore_alert end)
  end
  if not ok_exp then
    return false, nil, { code = "EXPORT_FAILED", message = tostring(exp_err) }
  end

  return true, {
    tempPng = tmp_png,
    tempJson = tmp_json,
    format = params.format == "array" and "array" or "hash",
    frameCount = #spr.frames,
  }, nil
end

return M
