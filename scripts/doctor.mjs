import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passCount = 0;
let warnCount = 0;
let failCount = 0;

function report(level, title, detail = "") {
  const icon = level === "PASS" ? "[PASS]" : level === "WARN" ? "[WARN]" : "[FAIL]";
  if (level === "PASS") passCount++;
  else if (level === "WARN") warnCount++;
  else failCount++;
  console.log(`${icon} ${title}${detail ? ` — ${detail}` : ""}`);
}

function sha256(filePath) {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash("sha256").update(buf).digest("hex").slice(0, 8);
}

function getAsepriteExtensionsDir() {
  if (process.platform === "win32") {
    return path.join(process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming"), "Aseprite", "extensions", "aseprite-ai-live-studio");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Aseprite", "extensions", "aseprite-ai-live-studio");
  }
  return path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"), "aseprite", "extensions", "aseprite-ai-live-studio");
}

function getRuntimeDir() {
  if (process.platform === "win32") {
    return path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"), "aseprite-ai-live-studio");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Caches", "aseprite-ai-live-studio");
  }
  return path.join(process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), ".cache"), "aseprite-ai-live-studio");
}

function listProcesses() {
  try {
    if (process.platform === "win32") {
      const psCmd =
        'Get-CimInstance Win32_Process | Where-Object { $_.Name -match "^(Aseprite|node)\\.exe$" } | Select-Object ProcessId,Name,CreationDate,CommandLine | ConvertTo-Json -Compress';
      const raw = execFileSync("powershell", ["-NoProfile", "-Command", psCmd], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 6000,
      }).trim();
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [parsed];
    }
    const raw = execFileSync("ps", ["-eo", "pid,comm,args"], {
      encoding: "utf8",
      timeout: 4000,
    });
    return raw
      .split("\n")
      .slice(1)
      .filter(Boolean)
      .map((line) => {
        const m = line.trim().match(/^(\d+)\s+(\S+)\s+(.*)$/);
        return m ? { ProcessId: Number(m[1]), Name: m[2], CommandLine: m[3] } : null;
      })
      .filter(Boolean);
  } catch {
    return null;
  }
}

async function main() {
  console.log("Aseprite AI Live Studio — Doctor\n");

  // 1. Source & build artifacts
  const rootPkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const srcExtDir = path.join(root, "packages", "extension");
  const srcExtPkg = JSON.parse(fs.readFileSync(path.join(srcExtDir, "package.json"), "utf8"));
  const serverEntry = path.join(root, "packages", "server", "dist", "index.js");
  if (fs.existsSync(serverEntry)) {
    const st = fs.statSync(serverEntry);
    report("PASS", "Server build", `v${rootPkg.version}, dist/index.js updated ${st.mtime.toLocaleString()}`);
  } else {
    report("FAIL", "Server build", `Missing ${serverEntry} (run npm run build)`);
  }

  // 2. Installed Aseprite extension sync
  const dstExtDir = getAsepriteExtensionsDir();
  const dstExtPkgPath = path.join(dstExtDir, "package.json");
  if (!fs.existsSync(dstExtPkgPath)) {
    report("FAIL", "Aseprite extension", `Not installed at ${dstExtDir} (run npm run install:ext)`);
  } else {
    const dstExtPkg = JSON.parse(fs.readFileSync(dstExtPkgPath, "utf8"));
    const mainMatch =
      fs.existsSync(path.join(dstExtDir, "main.lua")) &&
      sha256(path.join(srcExtDir, "main.lua")) === sha256(path.join(dstExtDir, "main.lua"));
    const coreMatch =
      fs.existsSync(path.join(dstExtDir, "handlers", "core_tools.lua")) &&
      sha256(path.join(srcExtDir, "handlers", "core_tools.lua")) ===
        sha256(path.join(dstExtDir, "handlers", "core_tools.lua"));
    if (dstExtPkg.version === srcExtPkg.version && mainMatch && coreMatch) {
      report("PASS", "Aseprite extension", `v${dstExtPkg.version} synced (main.lua & core_tools.lua match)`);
    } else {
      report(
        "WARN",
        "Aseprite extension",
        `version src=${srcExtPkg.version}/dst=${dstExtPkg.version}, mainMatch=${mainMatch}, coreMatch=${coreMatch} (run npm run install:ext)`
      );
    }
  }

  // 3. Bridge daemon health
  const sessionPath = path.join(getRuntimeDir(), "session.json");
  if (!fs.existsSync(sessionPath)) {
    report("WARN", "Bridge daemon", `No session.json at ${sessionPath} (daemon starts on first MCP call)`);
  } else {
    try {
      const session = JSON.parse(fs.readFileSync(sessionPath, "utf8"));
      const res = await fetch(`http://${session.wsHost}:${session.rpcPort}/health`, {
        signal: AbortSignal.timeout(2000),
      });
      if (!res.ok) {
        report("FAIL", "Bridge daemon", `HTTP ${res.status} on ${session.wsHost}:${session.rpcPort}/health`);
      } else {
        const health = await res.json();
        const verMatch = health.protocolVersion === rootPkg.version;
        const conn = health.connectedInstances ?? 0;
        if (health.ok && verMatch && conn >= 1) {
          report(
            "PASS",
            "Bridge daemon",
            `ok=true, v${health.protocolVersion}, connectedInstances=${conn}, pending=${health.pendingRequests ?? 0}`
          );
        } else {
          report(
            "WARN",
            "Bridge daemon",
            `ok=${health.ok}, v${health.protocolVersion} (repo v${rootPkg.version}), connectedInstances=${conn}`
          );
        }
      }
    } catch (err) {
      report("WARN", "Bridge daemon", `Not reachable (${err.message})`);
    }
  }

  // 4. Codex config & duplicate MCP check
  const codexDir = path.join(os.homedir(), ".codex");
  const cfgPath = path.join(codexDir, "config.toml");
  const pluginMetaPath = path.join(
    codexDir,
    "local-marketplaces",
    "aseprite-ai-live-studio",
    "plugins",
    "aseprite-ai-live-studio",
    ".codex-plugin",
    "plugin.json"
  );
  const pluginMcpPath = path.join(
    codexDir,
    "local-marketplaces",
    "aseprite-ai-live-studio",
    "plugins",
    "aseprite-ai-live-studio",
    ".mcp.json"
  );

  const hasTomlMcp = fs.existsSync(cfgPath) && fs.readFileSync(cfgPath, "utf8").includes("[mcp_servers.aseprite]");
  const hasPluginMeta = fs.existsSync(pluginMetaPath);
  const hasPluginMcp = fs.existsSync(pluginMcpPath);
  const hasPluginEnabled =
    fs.existsSync(cfgPath) &&
    fs.readFileSync(cfgPath, "utf8").includes('[plugins."aseprite-ai-live-studio@aseprite-ai-live-studio-local"]');

  if (hasTomlMcp && hasPluginMcp && hasPluginEnabled) {
    report(
      "WARN",
      "Codex MCP registration",
      "Duplicate registration detected: both [mcp_servers.aseprite] in config.toml and plugin .mcp.json exist (run npm run setup -- --client=codex)"
    );
  } else if (!hasTomlMcp && hasPluginMeta && hasPluginMcp && hasPluginEnabled) {
    const pJson = JSON.parse(fs.readFileSync(pluginMetaPath, "utf8"));
    report("PASS", "Codex MCP registration", `Single plugin entry v${pJson.version} (no duplicate [mcp_servers.aseprite])`);
  } else if (hasTomlMcp && !hasPluginMcp) {
    report("PASS", "Codex MCP registration", "Standalone [mcp_servers.aseprite] (--no-plugin mode)");
  } else {
    report(
      "WARN",
      "Codex MCP registration",
      `Incomplete setup (tomlMcp=${hasTomlMcp}, pluginMeta=${hasPluginMeta}, pluginEnabled=${hasPluginEnabled})`
    );
  }

  // Check Codex plugin cache versions
  const cacheDir = path.join(codexDir, "plugins", "cache", "aseprite-ai-live-studio-local", "aseprite-ai-live-studio");
  if (fs.existsSync(cacheDir)) {
    const vers = fs.readdirSync(cacheDir).filter((v) => fs.statSync(path.join(cacheDir, v)).isDirectory());
    if (vers.includes(rootPkg.version) && vers.length === 1) {
      report("PASS", "Codex plugin cache", `Cached v${vers[0]}`);
    } else {
      report("WARN", "Codex plugin cache", `Found cached versions: ${vers.join(", ")} (expected ${rootPkg.version}); restart Codex to refresh`);
    }
  }

  // 5. Process inspection
  const procs = listProcesses();
  if (procs === null) {
    report("WARN", "Process check", "Unable to inspect running processes");
  } else {
    const asepriteProcs = procs.filter((p) => /^aseprite(\.exe)?$/i.test(p.Name));
    const daemonProcs = procs.filter((p) => /bridge-daemon\.js/i.test(p.CommandLine || ""));
    const mcpProcs = procs.filter((p) => /packages[\\/]+server[\\/]+dist[\\/]+index\.js/i.test(p.CommandLine || ""));

    if (asepriteProcs.length === 1) {
      report("PASS", "Aseprite processes", `1 running (PID ${asepriteProcs[0].ProcessId})`);
    } else if (asepriteProcs.length === 0) {
      report("WARN", "Aseprite processes", "0 running (auto-launch will start Aseprite on first tool call)");
    } else {
      report("WARN", "Aseprite processes", `${asepriteProcs.length} running (PIDs ${asepriteProcs.map((p) => p.ProcessId).join(", ")}) — close duplicates`);
    }

    if (daemonProcs.length <= 1) {
      report("PASS", "Bridge daemon processes", `${daemonProcs.length} running`);
    } else {
      report("WARN", "Bridge daemon processes", `${daemonProcs.length} running (expected <= 1)`);
    }

    if (mcpProcs.length <= 2) {
      report("PASS", "MCP server processes", `${mcpProcs.length} running`);
    } else {
      report(
        "WARN",
        "MCP server processes",
        `${mcpProcs.length} running (PIDs ${mcpProcs.map((p) => p.ProcessId).join(", ")}) — restart Codex to clear stale stdio processes`
      );
    }
  }

  console.log(`\nSummary: ${passCount} passed, ${warnCount} warnings, ${failCount} failed`);
  if (failCount > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error("[doctor] Unexpected error:", err);
  process.exit(1);
});
