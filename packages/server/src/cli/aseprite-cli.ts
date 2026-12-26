import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { getRuntimeDir, normalizeWinPath } from "../session.js";

const COMMON_ASEPRITE_PATHS = [
  "C:\\Program Files (x86)\\Steam\\steamapps\\common\\Aseprite\\aseprite.exe",
  "C:\\Program Files\\Aseprite\\aseprite.exe",
  "C:\\Steam\\steamapps\\common\\Aseprite\\aseprite.exe",
  "D:\\Steam\\steamapps\\common\\Aseprite\\aseprite.exe",
  "D:\\SteamLibrary\\steamapps\\common\\Aseprite\\aseprite.exe",
  "E:\\Steam\\steamapps\\common\\Aseprite\\aseprite.exe",
  "E:\\SteamLibrary\\steamapps\\common\\Aseprite\\aseprite.exe",
  "F:\\Steam\\steamapps\\common\\Aseprite\\aseprite.exe",
  "F:\\SteamLibrary\\steamapps\\common\\Aseprite\\aseprite.exe",
];

function detectSteamAseprite(): string | null {
  if (process.platform !== "win32") return null;
  try {
    const out = execFileSync("reg", ["query", "HKCU\\Software\\Valve\\Steam", "/v", "SteamPath"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 2000,
    });
    const m = out.match(/SteamPath\s+REG_SZ\s+(.+)/i);
    if (!m) return null;
    const steamRoot = path.normalize(m[1].trim());
    const direct = path.join(steamRoot, "steamapps", "common", "Aseprite", "aseprite.exe");
    if (fs.existsSync(direct)) return direct;
    const vdfPath = path.join(steamRoot, "steamapps", "libraryfolders.vdf");
    if (fs.existsSync(vdfPath)) {
      const vdf = fs.readFileSync(vdfPath, "utf8");
      const pathMatches = vdf.matchAll(/"path"\s+"([^"]+)"/gi);
      for (const pm of pathMatches) {
        const lib = pm[1].replace(/\\\\/g, "\\");
        const candidate = path.join(lib, "steamapps", "common", "Aseprite", "aseprite.exe");
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  } catch {
    // ignore registry errors
  }
  return null;
}

export function detectAsepriteExe(): string | null {
  const envPath = process.env.ASEPRITE_EXE_PATH;
  if (envPath && fs.existsSync(envPath)) return envPath;
  for (const p of COMMON_ASEPRITE_PATHS) {
    if (fs.existsSync(p)) return p;
  }
  const steamFound = detectSteamAseprite();
  if (steamFound) return steamFound;
  return null;
}

export function atomicCopyAndVerify(
  srcPath: string,
  dstPath: string,
  opts?: { parseJson?: boolean }
): { ok: boolean; bytes: number; error?: string } {
  if (!fs.existsSync(srcPath)) {
    return { ok: false, bytes: 0, error: `Output missing: ${srcPath}` };
  }
  const stat = fs.statSync(srcPath);
  if (stat.size <= 0) {
    return { ok: false, bytes: 0, error: `Output is empty (0 bytes): ${srcPath}` };
  }
  if (opts?.parseJson) {
    try {
      JSON.parse(fs.readFileSync(srcPath, "utf8"));
    } catch (err) {
      return {
        ok: false,
        bytes: stat.size,
        error: `Invalid JSON output: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  fs.mkdirSync(path.dirname(dstPath), { recursive: true });
  const tmpDst = `${dstPath}.${process.pid}.${Date.now()}.tmp`;
  fs.copyFileSync(srcPath, tmpDst);
  fs.renameSync(tmpDst, dstPath);
  return { ok: true, bytes: stat.size };
}

export async function runHeadlessBatch(params: {
  inputFile: string;
  outputFile: string;
  openLiveFilenames: string[];
  extraArgs?: string[];
  scriptPath?: string;
  skipSaveAs?: boolean;
  timeoutMs?: number;
}): Promise<{
  ok: boolean;
  error?: { code: string; message: string };
  result?: { outputFile: string; bytes: number; elapsedMs: number };
}> {
  const exe = detectAsepriteExe();
  if (!exe) {
    return {
      ok: false,
      error: {
        code: "ASEPRITE_CLI_NOT_FOUND",
        message: "Could not locate aseprite.exe. Set ASEPRITE_EXE_PATH environment variable.",
      },
    };
  }

  const normIn = normalizeWinPath(params.inputFile);
  const normOut = normalizeWinPath(params.outputFile);
  const openSet = new Set(params.openLiveFilenames.filter(Boolean).map(normalizeWinPath));

  // Protect currently open live documents from disk overwrite conflicts.
  if (openSet.has(normOut)) {
    return {
      ok: false,
      error: {
        code: "LIVE_FILE_CONFLICT",
        message: `Target output '${params.outputFile}' is currently open in Live Aseprite. Use Live tools or export to a different path.`,
      },
    };
  }
  if (!fs.existsSync(params.inputFile)) {
    return {
      ok: false,
      error: { code: "INPUT_NOT_FOUND", message: `Input file not found: ${params.inputFile}` },
    };
  }

  const ext = path.extname(params.outputFile) || ".png";
  const tmpDir = path.join(getRuntimeDir(), "batch_tmp");
  fs.mkdirSync(tmpDir, { recursive: true });
  const tmpOut = path.join(tmpDir, `out_${process.pid}_${Date.now()}${ext}`);

  const args = ["-b", params.inputFile];
  if (params.extraArgs?.length) args.push(...params.extraArgs);
  if (params.scriptPath) args.push("--script", params.scriptPath);
  if (!params.skipSaveAs) args.push("--save-as", tmpOut);

  const t0 = Date.now();
  const proc = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
    const child = spawn(exe, args, { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      resolve({ code: -1, stderr: "Batch CLI timed out" });
    }, params.timeoutMs ?? 30_000);

    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stderr });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stderr: err.message });
    });
  });

  if (proc.code !== 0) {
    return {
      ok: false,
      error: {
        code: "CLI_FAILED",
        message: `aseprite -b exited with code ${proc.code}${proc.stderr ? `: ${proc.stderr.trim()}` : ""}`,
      },
    };
  }
  if (/error:|exception:/i.test(proc.stderr)) {
    return {
      ok: false,
      error: { code: "CLI_STDERR_ERROR", message: proc.stderr.trim() },
    };
  }

  if (params.skipSaveAs) {
    return {
      ok: true,
      result: {
        outputFile: params.outputFile,
        bytes: fs.existsSync(params.outputFile) ? fs.statSync(params.outputFile).size : 0,
        elapsedMs: Date.now() - t0,
      },
    };
  }

  const verify = atomicCopyAndVerify(tmpOut, params.outputFile, {
    parseJson: ext.toLowerCase() === ".json",
  });
  try {
    if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
  } catch {
    // ignore cleanup error
  }
  if (!verify.ok) {
    return {
      ok: false,
      error: { code: "INVALID_OUTPUT", message: verify.error ?? "Verification failed" },
    };
  }

  return {
    ok: true,
    result: {
      outputFile: params.outputFile,
      bytes: verify.bytes,
      elapsedMs: Date.now() - t0,
    },
  };
}
