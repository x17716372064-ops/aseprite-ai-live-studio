import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverEntry = path.join(root, "packages", "server", "dist", "index.js").replace(/\\/g, "/");
const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const clientArg = (args.find((a) => a.startsWith("--client=")) ?? "--client=codex").split("=")[1];

function log(msg) {
  console.log(`[setup] ${msg}`);
}

// 1. Ensure dependencies & build exist
if (!fs.existsSync(path.join(root, "node_modules"))) {
  log("Installing npm dependencies...");
  if (!dryRun) {
    execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", ["install"], {
      cwd: root,
      stdio: "inherit",
    });
  }
}

if (!fs.existsSync(path.join(root, "packages", "server", "dist", "index.js"))) {
  log("Building TypeScript workspaces...");
  if (!dryRun) {
    execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", ["run", "build"], {
      cwd: root,
      stdio: "inherit",
    });
  }
}

// 2. Install Aseprite extension
log("Installing Aseprite extension...");
if (!dryRun) {
  execFileSync(process.execPath, [path.join(root, "scripts", "install-extension.mjs")], {
    cwd: root,
    stdio: "inherit",
  });
}

// 3. Configure Codex CLI (~/.codex/config.toml) idempotently
function configureCodex() {
  const codexDir = path.join(os.homedir(), ".codex");
  const cfgPath = path.join(codexDir, "config.toml");
  const block = `[mcp_servers.aseprite]\ncommand = "node"\nargs = ["${serverEntry}"]\n`;

  let content = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, "utf8") : "";
  if (content.includes("[mcp_servers.aseprite]")) {
    const updated = content.replace(
      /\[mcp_servers\.aseprite\][\s\S]*?(?=\n\[|$)/,
      block.trimEnd()
    );
    if (updated === content) {
      log(`Codex config already up to date: ${cfgPath}`);
    } else {
      content = updated;
      log(`Updated [mcp_servers.aseprite] in ${cfgPath}`);
      if (!dryRun) {
        fs.mkdirSync(codexDir, { recursive: true });
        fs.writeFileSync(cfgPath, content, "utf8");
      }
    }
  } else {
    content = (content.trimEnd() ? content.trimEnd() + "\n\n" : "") + block;
    log(`Added [mcp_servers.aseprite] to ${cfgPath}`);
    if (!dryRun) {
      fs.mkdirSync(codexDir, { recursive: true });
      fs.writeFileSync(cfgPath, content, "utf8");
    }
  }

  // Also install the Codex Skill so users can invoke it directly in chat via @ / $.
  const skillSrc = path.join(root, "skills", "aseprite-pixel-craft", "SKILL.md");
  const skillDstDir = path.join(codexDir, "skills", "aseprite-ai-live-studio");
  const skillDst = path.join(skillDstDir, "SKILL.md");
  if (fs.existsSync(skillSrc)) {
    log(`Installed Codex skill: ${skillDst}`);
    if (!dryRun) {
      fs.mkdirSync(skillDstDir, { recursive: true });
      fs.copyFileSync(skillSrc, skillDst);
    }
  }
}

// 4. Configure Cursor / Claude JSON helper
function configureJsonMcp(label, cfgPath) {
  let obj = {};
  if (fs.existsSync(cfgPath)) {
    try {
      obj = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    } catch {
      log(`Skipped ${label} (existing JSON could not be parsed): ${cfgPath}`);
      return;
    }
  }
  obj.mcpServers = obj.mcpServers ?? {};
  obj.mcpServers.aseprite = {
    command: "node",
    args: [serverEntry],
  };
  log(`Configured ${label}: ${cfgPath}`);
  if (!dryRun) {
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, JSON.stringify(obj, null, 2) + "\n", "utf8");
  }
}

const clients = clientArg === "all" ? ["codex", "cursor", "claude"] : clientArg.split(",");
for (const c of clients) {
  const key = c.trim().toLowerCase();
  if (key === "codex") {
    configureCodex();
  } else if (key === "cursor") {
    configureJsonMcp("Cursor", path.join(os.homedir(), ".cursor", "mcp.json"));
  } else if (key === "claude") {
    const claudeCfg =
      process.platform === "win32"
        ? path.join(process.env.APPDATA ?? os.homedir(), "Claude", "claude_desktop_config.json")
        : process.platform === "darwin"
        ? path.join(os.homedir(), "Library", "Application Support", "Claude", "claude_desktop_config.json")
        : path.join(os.homedir(), ".config", "Claude", "claude_desktop_config.json");
    configureJsonMcp("Claude Desktop", claudeCfg);
  }
}

// 5. Hint about Aseprite executable
const commonPaths = [
  "E:\\Steam\\steamapps\\common\\Aseprite\\aseprite.exe",
  "C:\\Program Files (x86)\\Steam\\steamapps\\common\\Aseprite\\aseprite.exe",
  "C:\\Program Files\\Aseprite\\aseprite.exe",
  "D:\\SteamLibrary\\steamapps\\common\\Aseprite\\aseprite.exe",
  "E:\\SteamLibrary\\steamapps\\common\\Aseprite\\aseprite.exe",
];
const foundExe = process.env.ASEPRITE_EXE_PATH || commonPaths.find((p) => fs.existsSync(p));
if (foundExe) {
  log(`Detected Aseprite: ${foundExe}`);
} else {
  log("Note: aseprite.exe not found in common paths. Set ASEPRITE_EXE_PATH if using batch_run.");
}

log(dryRun ? "Dry run complete." : "Done! Restart Aseprite and your AI client to start drawing live.");
