import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PROTOCOL_VERSION,
  type BridgeMethod,
  type BridgeResponse,
  type SessionInfo,
} from "@aseprite-ai-live-studio/shared";
import { readSession } from "./session.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MAX_TEXT_BYTES = 16 * 1024;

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
    return await attempt();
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
