-- Aseprite AI Live Studio — High-speed Lua Helper Standard Library (H)
-- Injected into exec_lua environment to keep AI scripts concise, fast, and bug-free
-- without bloating the MCP tool count.

local H = {}

local function clamp(v, lo, hi)
  if v < lo then return lo end
  if v > hi then return hi end
  return v
end

local function rgb_to_hsl(r, g, b)
  r, g, b = r / 255, g / 255, b / 255
  local max_c = math.max(r, g, b)
  local min_c = math.min(r, g, b)
  local h, s, l = 0, 0, (max_c + min_c) / 2
  if max_c ~= min_c then
    local d = max_c - min_c
    s = l > 0.5 and d / (2 - max_c - min_c) or d / (max_c + min_c)
    if max_c == r then h = (g - b) / d + (g < b and 6 or 0)
    elseif max_c == g then h = (b - r) / d + 2
    else h = (r - g) / d + 4 end
    h = h / 6
  end
  return h, s, l
end

local function hue2rgb(p, q, t)
  if t < 0 then t = t + 1 end
  if t > 1 then t = t - 1 end
  if t < 1/6 then return p + (q - p) * 6 * t end
  if t < 1/2 then return q end
  if t < 2/3 then return p + (q - p) * (2/3 - t) * 6 end
  return p
end

local function hsl_to_rgb(h, s, l)
  local r, g, b
  if s == 0 then
    r, g, b = l, l, l
  else
    local q = l < 0.5 and l * (1 + s) or l + s - l * s
    local p = 2 * l - q
    r = hue2rgb(p, q, h + 1/3)
    g = hue2rgb(p, q, h)
    b = hue2rgb(p, q, h - 1/3)
  end
  return math.floor(r * 255 + 0.5), math.floor(g * 255 + 0.5), math.floor(b * 255 + 0.5)
end

-- Shift hue (degrees), saturation (-1..1), lightness (-1..1) of a packed RGBA pixel.
function H.hueShift(rgba_val, dh_deg, ds, dl)
  local a = app.pixelColor.rgbaA(rgba_val)
  if a == 0 then return rgba_val end
  local h, s, l = rgb_to_hsl(
    app.pixelColor.rgbaR(rgba_val),
    app.pixelColor.rgbaG(rgba_val),
    app.pixelColor.rgbaB(rgba_val)
  )
  h = (h + (dh_deg or 0) / 360) % 1
  s = clamp(s + (ds or 0), 0, 1)
  l = clamp(l + (dl or 0), 0, 1)
  local nr, ng, nb = hsl_to_rgb(h, s, l)
  return app.pixelColor.rgba(nr, ng, nb, a)
end

-- 4-way flood fill on an Image.
function H.floodFill(img, start_x, start_y, new_color)
  if start_x < 0 or start_y < 0 or start_x >= img.width or start_y >= img.height then return 0 end
  local target = img:getPixel(start_x, start_y)
  if target == new_color then return 0 end
  local qx, qy = { start_x }, { start_y }
  local head, tail = 1, 1
  local filled = 0
  img:drawPixel(start_x, start_y, new_color)
  filled = 1
  local w, h = img.width, img.height
  while head <= tail do
    local x, y = qx[head], qy[head]
    head = head + 1
    local dirs = { {x-1,y}, {x+1,y}, {x,y-1}, {x,y+1} }
    for i = 1, 4 do
      local nx, ny = dirs[i][1], dirs[i][2]
      if nx >= 0 and ny >= 0 and nx < w and ny < h and img:getPixel(nx, ny) == target then
        img:drawPixel(nx, ny, new_color)
        tail = tail + 1
        qx[tail] = nx
        qy[tail] = ny
        filled = filled + 1
      end
    end
  end
  return filled
end

-- Add a 1px outline around non-transparent pixels on an Image.
function H.outline(img, outline_color, eight_way)
  local w, h = img.width, img.height
  local to_paint = {}
  local is_solid = function(x, y)
    if x < 0 or y < 0 or x >= w or y >= h then return false end
    return app.pixelColor.rgbaA(img:getPixel(x, y)) > 0
  end
  for y = 0, h - 1 do
    for x = 0, w - 1 do
      if not is_solid(x, y) then
        local hit = is_solid(x-1,y) or is_solid(x+1,y) or is_solid(x,y-1) or is_solid(x,y+1)
        if not hit and eight_way then
          hit = is_solid(x-1,y-1) or is_solid(x+1,y-1) or is_solid(x-1,y+1) or is_solid(x+1,y+1)
        end
        if hit then
          to_paint[#to_paint + 1] = { x, y }
        end
      end
    end
  end
  for i = 1, #to_paint do
    img:drawPixel(to_paint[i][1], to_paint[i][2], outline_color)
  end
  return #to_paint
end

-- Replace exact pixel value across an Image.
function H.replaceColor(img, old_color, new_color)
  local count = 0
  for it in img:pixels() do
    if it() == old_color then
      it(new_color)
      count = count + 1
    end
  end
  return count
end

-- Ordered Bayer dithering fill in a rectangle.
-- pattern: "checker" | "bayer2x2" (default) | "bayer4x4" | "bayer8x8"
local BAYER_MATRICES = {
  checker = { size = 2, div = 2, m = { { 0, 1 }, { 1, 0 } } },
  bayer2x2 = { size = 2, div = 4, m = { { 0, 2 }, { 3, 1 } } },
  bayer4x4 = {
    size = 4, div = 16,
    m = {
      {  0,  8,  2, 10 },
      { 12,  4, 14,  6 },
      {  3, 11,  1,  9 },
      { 15,  7, 13,  5 },
    },
  },
  bayer8x8 = {
    size = 8, div = 64,
    m = {
      {  0, 32,  8, 40,  2, 34, 10, 42 },
      { 48, 16, 56, 24, 50, 18, 58, 26 },
      { 12, 44,  4, 36, 14, 46,  6, 38 },
      { 60, 28, 52, 20, 62, 30, 54, 22 },
      {  3, 35, 11, 43,  1, 33,  9, 41 },
      { 51, 19, 59, 27, 49, 17, 57, 25 },
      { 15, 47,  7, 39, 13, 45,  5, 37 },
      { 63, 31, 55, 23, 61, 29, 53, 21 },
    },
  },
}

function H.dither(img, x0, y0, w, h, color_a, color_b, ratio, pattern)
  ratio = clamp(ratio or 0.5, 0, 1)
  local mat = BAYER_MATRICES[pattern or "bayer2x2"] or BAYER_MATRICES.bayer2x2
  local sz, div, m = mat.size, mat.div, mat.m
  local count = 0
  for y = y0, y0 + h - 1 do
    for x = x0, x0 + w - 1 do
      if x >= 0 and y >= 0 and x < img.width and y < img.height then
        local t = m[(y % sz) + 1][(x % sz) + 1] / div
        img:drawPixel(x, y, (ratio > t) and color_b or color_a)
        count = count + 1
      end
    end
  end
  return count
end

-- Flip an Image in-place ("horizontal" or "vertical").
function H.flip(img, mode)
  if mode == "vertical" then
    img:flip(FlipType.VERTICAL)
  else
    img:flip(FlipType.HORIZONTAL)
  end
  return true
end

-- Return top N color histogram entries for an RGB Image.
function H.histogram(img, limit)
  limit = limit or 16
  local counts = {}
  for it in img:pixels() do
    local v = it()
    if app.pixelColor.rgbaA(v) > 0 then
      local hex = string.format("#%02X%02X%02X%02X",
        app.pixelColor.rgbaR(v), app.pixelColor.rgbaG(v),
        app.pixelColor.rgbaB(v), app.pixelColor.rgbaA(v))
      counts[hex] = (counts[hex] or 0) + 1
    end
  end
  local list = {}
  for hex, n in pairs(counts) do
    list[#list + 1] = { color = hex, count = n }
  end
  table.sort(list, function(a, b) return a.count > b.count end)
  local out = {}
  for i = 1, math.min(limit, #list) do out[i] = list[i] end
  return out
end

-- Selection helpers.
function H.selectRect(spr, x, y, w, h, mode)
  local rect = Rectangle(x, y, w, h)
  if mode == "add" then
    spr.selection:add(rect)
  elseif mode == "subtract" then
    spr.selection:subtract(rect)
  else
    spr.selection:select(rect)
  end
  return true
end

function H.clearSelection(spr)
  spr.selection:deselect()
  return true
end

-- Tilemap helpers: set a tile index at tile coordinates (tx, ty) on a tilemap layer.
function H.tileSet(spr, layer, frame_idx, tx, ty, tile_index)
  if not layer or not layer.isTilemap then
    error("H.tileSet requires a tilemap layer")
  end
  local cel = layer:cel(frame_idx)
  if not cel then
    local grid = layer.tileset.grid
    local tw = math.max(1, math.ceil(spr.width / grid.tileSize.width))
    local th = math.max(1, math.ceil(spr.height / grid.tileSize.height))
    cel = spr:newCel(layer, frame_idx, Image(tw, th, ColorMode.TILEMAP), Point(0, 0))
  end
  cel.image:drawPixel(tx, ty, tile_index)
  return true
end

function H.tileFill(spr, layer, frame_idx, x0, y0, w, h, tile_index)
  for ty = y0, y0 + h - 1 do
    for tx = x0, x0 + w - 1 do
      H.tileSet(spr, layer, frame_idx, tx, ty, tile_index)
    end
  end
  return w * h
end

return H
