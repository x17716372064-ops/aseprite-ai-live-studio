import { execFileSync, spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PROTOCOL_VERSION,
  type BridgeMethod,
  type BridgeResponse,
  type SessionInfo,
} from "@aseprite-ai-live-studio/shared";
import { detectAsepriteExe } from "./cli/aseprite-cli.js";
import { readSession } from "./session.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const COMPACT_MODE =
  process.env.ASEPRITE_COMPACT_MODE === "1" || process.env.ASEPRITE_COMPACT_MODE === "true";
const MAX_TEXT_BYTES = COMPACT_MODE ? 12 * 1024 : 16 * 1024;
let lastAutoLaunchAt = 0;

function isAsepriteProcessRunning(): boolean {
  try {
    if (process.platform === "win32") {
      const out = execFileSync("tasklist", ["/FI", "IMAGENAME eq aseprite.exe", "/NH"], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 2000,
      });
      return out.toLowerCase().includes("aseprite.exe");
    }
    execFileSync("pgrep", ["-x", "aseprite"], { stdio: "ignore", timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}

async function tryAutoLaunchAseprite(session: SessionInfo): Promise<boolean> {
  if (process.env.ASEPRITE_AUTO_LAUNCH === "0" || process.env.ASEPRITE_AUTO_LAUNCH === "false") {
    return false;
  }
  const alreadyRunning = isAsepriteProcessRunning();
  if (!alreadyRunning) {
    // Avoid launch storms if extension isn't installed or user keeps closing Aseprite.
    if (Date.now() - lastAutoLaunchAt < 60_000) return false;
    const exe = detectAsepriteExe();
    if (!exe) return false;

    lastAutoLaunchAt = Date.now();
    try {
      const child = spawn(exe, [], { detached: true, stdio: "ignore" });
      child.unref();
    } catch {
      return false;
    }
  }

  // Wait for running or newly-launched Aseprite to (re)connect.
  const deadline = Date.now() + (alreadyRunning ? 6_000 : 12_000);
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 300));
    try {
      const res = await fetch(`http://${session.wsHost}:${session.rpcPort}/health`, {
        signal: AbortSignal.timeout(1000),
      });
      if (!res.ok) continue;
      const data = (await res.json()) as { connectedInstances?: number };
      if ((data.connectedInstances ?? 0) >= 1) return true;
    } catch {
      // keep waiting
    }
  }
  return false;
}

function isReadOnly(method: BridgeMethod): boolean {
  return (
    method === "studio.status" ||
    method === "canvas.inspect" ||
    method === "canvas.snapshot" ||
    method === "pixel.lint" ||
    method === "export.sheet"
  );
}

async function checkHealth(session: SessionInfo): Promise<{ ok: boolean; protocolVersion?: string }> {
  try {
    const res = await fetch(`http://${session.wsHost}:${session.rpcPort}/health`, {
      signal: AbortSignal.timeout(1200),
    });
    if (!res.ok) return { ok: false };
    const data = (await res.json()) as { ok?: boolean; protocolVersion?: string };
    return { ok: Boolean(data.ok), protocolVersion: data.protocolVersion };
  } catch {
    return { ok: false };
  }
}

export async function ensureBridgeDaemon(): Promise<SessionInfo> {
  const existing = readSession();
  if (existing) {
    const health = await checkHealth(existing);
    if (health.ok) {
      if (health.protocolVersion && health.protocolVersion !== PROTOCOL_VERSION) {
        throw new Error(
          `Running bridge protocolVersion (${health.protocolVersion}) mismatches server (${PROTOCOL_VERSION}). Restart the bridge daemon.`
        );
      }
      return existing;
    }
  }

  // Spawn detached singleton bridge daemon so closing one MCP session won't kill it.
  const daemonEntry = path.join(__dirname, "bridge-daemon.js");
  const child = spawn(process.execPath, [daemonEntry], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 150));
    const session = readSession();
    if (!session) continue;
    const health = await checkHealth(session);
    if (health.ok) return session;
  }

  throw new Error("Timed out waiting for Aseprite Bridge daemon to start.");
}

function isNoAsepriteConnected(result: BridgeResponse): boolean {
  if (!result.ok && result.error?.code === "NO_ASEPRITE_CONNECTED") return true;
  if (result.ok && result.result && typeof result.result === "object") {
    const r = result.result as { connectedInstances?: number };
    if (r.connectedInstances === 0) return true;
  }
  return false;
}

export async function callBridge(params: {
  method: BridgeMethod;
  targetSpriteId?: string;
  transactionName?: string | null;
  maxInstructions?: number;
  timeoutMs?: number;
  params?: Record<string, unknown>;
}): Promise<BridgeResponse> {
  const session = await ensureBridgeDaemon();
  const attempt = async (): Promise<BridgeResponse> => {
    const res = await fetch(`http://${session.wsHost}:${session.rpcPort}/rpc`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-bridge-token": session.token,
      },
      body: JSON.stringify({
        method: params.method,
        targetSpriteId: params.targetSpriteId,
        transactionName: params.transactionName,
        maxInstructions: params.maxInstructions,
        timeoutMs: params.timeoutMs,
        params: params.params ?? {},
      }),
      signal: AbortSignal.timeout((params.timeoutMs ?? 15_000) + 2000),
    });
    return (await res.json()) as BridgeResponse;
  };

  try {
    let result = await attempt();
    if (
      isNoAsepriteConnected(result) &&
      params.method !== "export.sheet" &&
      (await tryAutoLaunchAseprite(session))
    ) {
      result = await attempt();
    }
    return result;
  } catch (err) {
    if (isReadOnly(params.method)) {
      return await attempt();
    }
    return {
      id: "client-error",
      ok: false,
      error: {
        code: "UNKNOWN_OUTCOME",
        message: `Bridge request failed before confirming write outcome: ${
          err instanceof Error ? err.message : String(err)
        }`,
      },
    };
  }
}

export function formatToolResult(payload: unknown): { content: Array<{ type: "text"; text: string }> } {
  const raw = JSON.stringify(payload);
  if (Buffer.byteLength(raw, "utf8") <= MAX_TEXT_BYTES) {
    return { content: [{ type: "text", text: raw }] };
  }
  // Structured truncation so MCP clients always receive valid JSON.
  const clipped = raw.slice(0, MAX_TEXT_BYTES - 256);
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          truncated: true,
          originalBytes: Buffer.byteLength(raw, "utf8"),
          maxBytes: MAX_TEXT_BYTES,
          hint: "Response exceeded budget. Narrow `region` or return summarized data from exec_lua.",
          preview: clipped,
        }),
      },
    ],
  };
}
