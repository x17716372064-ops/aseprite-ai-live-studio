import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const extDir = path.join(root, "packages", "extension");
const distDir = path.join(root, "dist");
const outZip = path.join(distDir, "aseprite-ai-live-studio.zip");
const outExt = path.join(distDir, "aseprite-ai-live-studio.aseprite-extension");

fs.mkdirSync(distDir, { recursive: true });
for (const f of [outZip, outExt]) {
  if (fs.existsSync(f)) fs.unlinkSync(f);
}

if (process.platform === "win32") {
  const escapedSrc = extDir.replace(/'/g, "''");
  const escapedDst = outZip.replace(/'/g, "''");
  execFileSync(
    "pwsh",
    [
      "-NoProfile",
      "-Command",
      `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory('${escapedSrc}', '${escapedDst}')`,
    ],
    { stdio: "inherit" }
  );
} else {
  execFileSync("zip", ["-r", outZip, "."], { cwd: extDir, stdio: "inherit" });
}

fs.renameSync(outZip, outExt);
console.log(`Packaged: ${outExt} (${fs.statSync(outExt).size} bytes)`);
