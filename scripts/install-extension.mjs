import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = path.join(root, "packages", "extension");

function getAsepriteExtDir() {
  if (process.platform === "win32") {
    const appData = process.env.APPDATA;
    if (!appData) throw new Error("APPDATA env var is not set");
    return path.join(appData, "Aseprite", "extensions", "aseprite-ai-live-studio");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Aseprite", "extensions", "aseprite-ai-live-studio");
  }
  return path.join(os.homedir(), ".config", "aseprite", "extensions", "aseprite-ai-live-studio");
}

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

const dstDir = getAsepriteExtDir();
if (fs.existsSync(dstDir)) fs.rmSync(dstDir, { recursive: true, force: true });
copyDir(srcDir, dstDir);
console.log(`Installed extension to: ${dstDir}`);
console.log("Restart Aseprite (if running) to activate AI Live Studio.");
