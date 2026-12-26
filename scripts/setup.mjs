import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverEntry = path.join(root, "packages", "server", "dist", "index.js").replace(/\\/g, "/");
const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const noPlugin = args.includes("--no-plugin");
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
  const mcpBlock = `[mcp_servers.aseprite]\ncommand = "node"\nargs = ["${serverEntry}"]\n`;
  const mcpSectionRegex = /(?:^|\r?\n)\[mcp_servers\.aseprite\][\s\S]*?(?=\r?\n\[|$)/;

  let content = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, "utf8") : "";
  if (noPlugin) {
    if (content.includes("[mcp_servers.aseprite]")) {
      const updated = content.replace(
        /\[mcp_servers\.aseprite\][\s\S]*?(?=\r?\n\[|$)/,
        mcpBlock.trimEnd()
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
      content = (content.trimEnd() ? content.trimEnd() + "\n\n" : "") + mcpBlock;
      log(`Added [mcp_servers.aseprite] to ${cfgPath}`);
      if (!dryRun) {
        fs.mkdirSync(codexDir, { recursive: true });
        fs.writeFileSync(cfgPath, content, "utf8");
      }
    }
  } else if (mcpSectionRegex.test(content)) {
    // Avoid duplicate MCP server registration when the local Codex plugin already declares mcpServers.aseprite.
    content = content.replace(mcpSectionRegex, "").replace(/\r?\n{3,}/g, "\n\n").trimEnd() + "\n";
    log(`Removed duplicate [mcp_servers.aseprite] from ${cfgPath} (now provided by local Codex plugin)`);
    if (!dryRun) {
      fs.mkdirSync(codexDir, { recursive: true });
      fs.writeFileSync(cfgPath, content, "utf8");
    }
  } else {
    log(`Codex config has no duplicate [mcp_servers.aseprite] entry: ${cfgPath}`);
  }

  // Also install the Codex Skill so users can invoke it directly in chat via $.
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

  if (noPlugin) {
    log("Skipped Codex local plugin marketplace registration (--no-plugin).");
    return;
  }

  // Register as a local Codex Plugin Marketplace so it shows up in Plugins & @ menu!
  const pkgJson = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const ver = pkgJson.version || "0.4.0";
  const mpRoot = path.join(codexDir, "local-marketplaces", "aseprite-ai-live-studio");
  const mpJsonDir = path.join(mpRoot, ".agents", "plugins");
  const pluginRoot = path.join(mpRoot, "plugins", "aseprite-ai-live-studio");
  const pluginMetaDir = path.join(pluginRoot, ".codex-plugin");
  const pluginSkillDir = path.join(pluginRoot, "skills", "aseprite-ai-live-studio");

  const marketplaceJson = {
    name: "aseprite-ai-live-studio-local",
    interface: { displayName: "Aseprite AI Live Studio (Local)" },
    plugins: [
      {
        name: "aseprite-ai-live-studio",
        source: { source: "local", path: "./plugins/aseprite-ai-live-studio" },
        policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
        category: "Design & Creative",
      },
    ],
  };

  const pluginJson = {
    name: "aseprite-ai-live-studio",
    version: ver,
    description:
      "Real-time AI pixel art, animation, Tilemap, snapshot diff, and Unity/Godot export directly inside Aseprite (no mouse simulation). Aliases: @aseprite, @aseprite-ai-live-studio.",
    repository: "https://github.com/x17716372064-ops/aseprite-ai-live-studio",
    license: "MIT",
    keywords: ["aseprite", "pixel-art", "animation", "mcp", "godot", "unity"],
    mcpServers: "./.mcp.json",
    skills: "./skills/",
    author: { name: "x17716372064-ops", url: "https://github.com/x17716372064-ops" },
    interface: {
      displayName: "Aseprite AI Live Studio",
      shortDescription: "Draw & animate pixel art live inside Aseprite.",
      longDescription:
        "Connects Codex directly to a running Aseprite editor over local WebSocket + Lua API with 12 concise MCP tools, H Lua helper library, snapshots, contact sheets, and Unity/Godot exports.",
      developerName: "x17716372064-ops",
      category: "Design & Creative",
      capabilities: ["MCP", "Read", "Write"],
      defaultPrompt: [
        "画一只 32x32 戴红围巾的像素小企鹅并给我看放大预览",
        "把当前角色做成 4 帧 idle 呼吸循环动画并导出 Contact Sheet",
      ],
      brandColor: "#7C5CFF",
    },
  };

  const pluginMcpJson = {
    mcpServers: {
      aseprite: {
        command: "node",
        args: [serverEntry],
      },
    },
  };

  log(`Registered Codex local plugin marketplace: ${mpRoot}`);
  if (!dryRun) {
    fs.mkdirSync(mpJsonDir, { recursive: true });
    fs.mkdirSync(pluginMetaDir, { recursive: true });
    fs.mkdirSync(pluginSkillDir, { recursive: true });
    fs.writeFileSync(path.join(mpJsonDir, "marketplace.json"), JSON.stringify(marketplaceJson, null, 2) + "\n", "utf8");
    fs.writeFileSync(path.join(pluginMetaDir, "plugin.json"), JSON.stringify(pluginJson, null, 2) + "\n", "utf8");
    fs.writeFileSync(path.join(pluginRoot, ".mcp.json"), JSON.stringify(pluginMcpJson, null, 2) + "\n", "utf8");
    if (fs.existsSync(skillSrc)) {
      fs.copyFileSync(skillSrc, path.join(pluginSkillDir, "SKILL.md"));
    }

    // Update config.toml with [marketplaces.aseprite-ai-live-studio-local] and [plugins."..."]
    let cfg = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, "utf8") : "";
    const mpHeader = `[marketplaces.aseprite-ai-live-studio-local]`;
    const mpSource = process.platform === "win32" ? `\\\\?\\${mpRoot}` : mpRoot;
    const mpBlock = `${mpHeader}\nsource_type = "local"\nsource = '${mpSource}'\n`;
    if (cfg.includes(mpHeader)) {
      cfg = cfg.replace(/\[marketplaces\.aseprite-ai-live-studio-local\][\s\S]*?(?=\n\[|$)/, mpBlock.trimEnd());
    } else {
      cfg = (cfg.trimEnd() ? cfg.trimEnd() + "\n\n" : "") + mpBlock;
    }

    const plHeader = `[plugins."aseprite-ai-live-studio@aseprite-ai-live-studio-local"]`;
    const plBlock = `${plHeader}\nenabled = true\n`;
    if (cfg.includes(plHeader)) {
      cfg = cfg.replace(/\[plugins\."aseprite-ai-live-studio@aseprite-ai-live-studio-local"\][\s\S]*?(?=\n\[|$)/, plBlock.trimEnd());
    } else {
      cfg = (cfg.trimEnd() ? cfg.trimEnd() + "\n\n" : "") + plBlock;
    }

    fs.writeFileSync(cfgPath, cfg, "utf8");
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
