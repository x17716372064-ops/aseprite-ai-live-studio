import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

interface SheetFrameRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface ParsedSheetFrame {
  name: string;
  frame: SheetFrameRect;
  duration: number;
}

interface ParsedSheetData {
  frames: ParsedSheetFrame[];
  meta?: {
    size?: { w: number; h: number };
    frameTags?: Array<{ name: string; from: number; to: number }>;
  };
}

function parseSheetJson(jsonPath: string): ParsedSheetData {
  const raw = JSON.parse(fs.readFileSync(jsonPath, "utf8")) as {
    frames?:
      | Array<{ filename: string; frame: SheetFrameRect; duration?: number }>
      | Record<string, { frame: SheetFrameRect; duration?: number }>;
    meta?: ParsedSheetData["meta"];
  };
  const frames: ParsedSheetFrame[] = [];
  if (Array.isArray(raw.frames)) {
    for (const f of raw.frames) {
      frames.push({ name: f.filename, frame: f.frame, duration: f.duration ?? 100 });
    }
  } else if (raw.frames && typeof raw.frames === "object") {
    for (const [k, v] of Object.entries(raw.frames)) {
      frames.push({ name: k, frame: v.frame, duration: v.duration ?? 100 });
    }
  }
  return { frames, meta: raw.meta };
}

/**
 * Generate a Unity .meta file with Multiple sprite slices from an Aseprite JSON sheet.
 */
export function writeUnityMeta(pngPath: string, jsonPath: string): string {
  const data = parseSheetJson(jsonPath);
  const sheetH = data.meta?.size?.h ?? 0;
  const guid = crypto.createHash("md5").update(path.resolve(pngPath)).digest("hex");
  const lines: string[] = [
    "fileFormatVersion: 2",
    `guid: ${guid}`,
    "TextureImporter:",
    "  internalIDToNameTable: []",
    "  textureType: 8",
    "  spriteMode: 2",
    "  spritePixelsToUnits: 16",
    "  filterMode: 0",
    "  textureCompression: 0",
    "  spriteSheet:",
    "    serializedVersion: 2",
    "    sprites:",
  ];
  for (let i = 0; i < data.frames.length; i++) {
    const f = data.frames[i];
    // Unity sprite rect Y is bottom-up.
    const unityY = sheetH > 0 ? sheetH - f.frame.y - f.frame.h : f.frame.y;
    const safeName = f.name.replace(/[^a-zA-Z0-9_-]/g, "_");
    lines.push(
      `    - serializedVersion: 2`,
      `      name: ${safeName}`,
      `      rect:`,
      `        serializedVersion: 2`,
      `        x: ${f.frame.x}`,
      `        y: ${unityY}`,
      `        width: ${f.frame.w}`,
      `        height: ${f.frame.h}`,
      `      alignment: 0`,
      `      pivot: {x: 0.5, y: 0.5}`,
      `      internalID: ${100000 + i}`
    );
  }
  const metaPath = `${pngPath}.meta`;
  fs.writeFileSync(metaPath, lines.join("\n") + "\n", "utf8");
  return metaPath;
}

/**
 * Generate a Godot 4 SpriteFrames .tres resource from an Aseprite JSON sheet.
 */
export function writeGodotSpriteFrames(pngPath: string, jsonPath: string): string {
  const data = parseSheetJson(jsonPath);
  const texName = path.basename(pngPath);
  const tresPath = pngPath.replace(/\.png$/i, "") + "_frames.tres";

  const lines: string[] = [
    `[gd_resource type="SpriteFrames" load_steps=${data.frames.length + 2} format=3]`,
    "",
    `[ext_resource type="Texture2D" path="res://${texName}" id="1_sheet"]`,
    "",
  ];

  data.frames.forEach((f, idx) => {
    lines.push(
      `[sub_resource type="AtlasTexture" id="AtlasTexture_${idx}"]`,
      `atlas = ExtResource("1_sheet")`,
      `region = Rect2(${f.frame.x}, ${f.frame.y}, ${f.frame.w}, ${f.frame.h})`,
      ""
    );
  });

  const tags =
    data.meta?.frameTags && data.meta.frameTags.length > 0
      ? data.meta.frameTags
      : [{ name: "default", from: 0, to: Math.max(0, data.frames.length - 1) }];

  lines.push("[resource]", "animations = [");
  tags.forEach((tag, ti) => {
    const baseMs = Math.max(1, data.frames[tag.from]?.duration ?? 100);
    const fps = 1000 / baseMs;
    const frameEntries: string[] = [];
    for (let i = tag.from; i <= tag.to && i < data.frames.length; i++) {
      // Godot 4 SpriteFrames frame `duration` is a multiplier relative to `speed` (FPS), NOT seconds.
      const mult = Math.max(0.01, (data.frames[i].duration || baseMs) / baseMs);
      frameEntries.push(`{"duration": ${mult.toFixed(3)}, "texture": SubResource("AtlasTexture_${i}")}`);
    }
    const safeTagName = tag.name.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\r\n]/g, " ");
    lines.push(
      "{",
      `"frames": [${frameEntries.join(", ")}],`,
      `"loop": true,`,
      `"name": &"${safeTagName}",`,
      `"speed": ${fps.toFixed(2)}`,
      `}${ti < tags.length - 1 ? "," : ""}`
    );
  });
  lines.push("]");

  fs.writeFileSync(tresPath, lines.join("\n") + "\n", "utf8");
  return tresPath;
}
