-- Minimal defensive RFC 8259 JSON encoder/decoder for Aseprite Lua 5.4
-- Protects against: circular refs, userdata/functions, NaN/Infinity, sparse tables, deep nesting.

local json = {}

local function escape_str(s)
  s = tostring(s)
  s = s:gsub("\\", "\\\\")
       :gsub('"', '\\"')
       :gsub("\b", "\\b")
       :gsub("\f", "\\f")
       :gsub("\n", "\\n")
       :gsub("\r", "\\r")
       :gsub("\t", "\\t")
       :gsub("[%c]", function(c)
         return string.format("\\u%04x", string.byte(c))
       end)
  return '"' .. s .. '"'
end

local function is_dense_array(t)
  local count = 0
  local max_idx = 0
  for k, _ in pairs(t) do
    if type(k) ~= "number" or k < 1 or math.floor(k) ~= k then
      return false, 0
    end
    count = count + 1
    if k > max_idx then max_idx = k end
  end
  if count == 0 then
    return true, 0
  end
  if max_idx ~= count then
    return false, 0
  end
  return true, max_idx
end

local function encode_value(val, seen, depth, meta)
  local tv = type(val)
  if val == nil then
    return "null"
  elseif tv == "boolean" then
    return val and "true" or "false"
  elseif tv == "number" then
    if val ~= val or val == math.huge or val == -math.huge then
      meta.sanitized = true
      return "null"
    end
    return string.format("%.14g", val)
  elseif tv == "string" then
    return escape_str(val)
  elseif tv == "table" then
    if seen[val] then
      meta.sanitized = true
      return '"<circular>"'
    end
    if depth >= 12 then
      meta.sanitized = true
      return '"<max_depth>"'
    end
    seen[val] = true
    local dense, n = is_dense_array(val)
    local out
    if dense then
      local parts = {}
      for i = 1, n do
        parts[i] = encode_value(val[i], seen, depth + 1, meta)
      end
      out = "[" .. table.concat(parts, ",") .. "]"
    else
      local parts = {}
      for k, v in pairs(val) do
        local key_str = escape_str(tostring(k))
        parts[#parts + 1] = key_str .. ":" .. encode_value(v, seen, depth + 1, meta)
      end
      out = "{" .. table.concat(parts, ",") .. "}"
    end
    seen[val] = nil
    return out
  else
    meta.sanitized = true
    return escape_str("<" .. tv .. ":" .. tostring(val) .. ">")
  end
end

function json.encode(val)
  local meta = { sanitized = false }
  local encoded = encode_value(val, {}, 0, meta)
  return encoded, meta.sanitized
end

-- Decoder
local function decode_error(str, idx, msg)
  error("JSON decode error at " .. tostring(idx) .. ": " .. msg)
end

local function skip_ws(str, idx)
  local i = idx
  local len = #str
  while i <= len do
    local b = string.byte(str, i)
    if b == 32 or b == 9 or b == 10 or b == 13 then
      i = i + 1
    else
      break
    end
  end
  return i
end

local parse_value

local function parse_string(str, idx)
  local i = idx + 1
  local len = #str
  local buf = {}
  while i <= len do
    local c = string.sub(str, i, i)
    if c == '"' then
      return table.concat(buf), i + 1
    elseif c == "\\" then
      local n = string.sub(str, i + 1, i + 1)
      if n == '"' or n == "\\" or n == "/" then
        buf[#buf + 1] = n
        i = i + 2
      elseif n == "b" then
        buf[#buf + 1] = "\b"; i = i + 2
      elseif n == "f" then
        buf[#buf + 1] = "\f"; i = i + 2
      elseif n == "n" then
        buf[#buf + 1] = "\n"; i = i + 2
      elseif n == "r" then
        buf[#buf + 1] = "\r"; i = i + 2
      elseif n == "t" then
        buf[#buf + 1] = "\t"; i = i + 2
      elseif n == "u" then
        local hex = string.sub(str, i + 2, i + 5)
        local cp = tonumber(hex, 16)
        if not cp then decode_error(str, i, "invalid unicode escape") end
        if cp >= 0xD800 and cp <= 0xDBFF and string.sub(str, i + 6, i + 7) == "\\u" then
          local low = tonumber(string.sub(str, i + 8, i + 11), 16)
          if low and low >= 0xDC00 and low <= 0xDFFF then
            cp = 0x10000 + ((cp - 0xD800) * 0x400) + (low - 0xDC00)
            buf[#buf + 1] = utf8.char(cp)
            i = i + 12
          else
            buf[#buf + 1] = utf8.char(cp)
            i = i + 6
          end
        else
          buf[#buf + 1] = utf8.char(cp)
          i = i + 6
        end
      else
        decode_error(str, i, "invalid escape")
      end
    else
      buf[#buf + 1] = c
      i = i + 1
    end
  end
  decode_error(str, idx, "unterminated string")
end

local function parse_number(str, idx)
  local s, e = string.find(str, "^-?%d+%.?%d*[eE]?[+-]?%d*", idx)
  if not s then decode_error(str, idx, "invalid number") end
  local num = tonumber(string.sub(str, s, e))
  if not num then decode_error(str, idx, "invalid number") end
  return num, e + 1
end

local function parse_array(str, idx)
  local arr = {}
  local i = skip_ws(str, idx + 1)
  if string.sub(str, i, i) == "]" then
    return arr, i + 1
  end
  while true do
    local v
    v, i = parse_value(str, i)
    arr[#arr + 1] = v
    i = skip_ws(str, i)
    local c = string.sub(str, i, i)
    if c == "]" then
      return arr, i + 1
    elseif c == "," then
      i = skip_ws(str, i + 1)
    else
      decode_error(str, i, "expected ',' or ']'")
    end
  end
end

local function parse_object(str, idx)
  local obj = {}
  local i = skip_ws(str, idx + 1)
  if string.sub(str, i, i) == "}" then
    return obj, i + 1
  end
  while true do
    if string.sub(str, i, i) ~= '"' then
      decode_error(str, i, "expected string key")
    end
    local k
    k, i = parse_string(str, i)
    i = skip_ws(str, i)
    if string.sub(str, i, i) ~= ":" then
      decode_error(str, i, "expected ':'")
    end
    i = skip_ws(str, i + 1)
    local v
    v, i = parse_value(str, i)
    obj[k] = v
    i = skip_ws(str, i)
    local c = string.sub(str, i, i)
    if c == "}" then
      return obj, i + 1
    elseif c == "," then
      i = skip_ws(str, i + 1)
    else
      decode_error(str, i, "expected ',' or '}'")
    end
  end
end

parse_value = function(str, idx)
  local i = skip_ws(str, idx)
  local c = string.sub(str, i, i)
  if c == '"' then return parse_string(str, i)
  elseif c == "{" then return parse_object(str, i)
  elseif c == "[" then return parse_array(str, i)
  elseif c == "t" and string.sub(str, i, i + 3) == "true" then return true, i + 4
  elseif c == "f" and string.sub(str, i, i + 4) == "false" then return false, i + 5
  elseif c == "n" and string.sub(str, i, i + 3) == "null" then return nil, i + 4
  elseif c == "-" or (c >= "0" and c <= "9") then return parse_number(str, i)
  else decode_error(str, i, "unexpected char '" .. c .. "'") end
end

function json.decode(str)
  if type(str) ~= "string" then
    error("JSON decode expects string")
  end
  local val, idx = parse_value(str, 1)
  idx = skip_ws(str, idx)
  if idx <= #str then
    decode_error(str, idx, "unexpected trailing characters")
  end
  return val
end

return json
