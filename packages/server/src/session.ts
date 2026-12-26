import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import type { SessionInfo } from "@aseprite-ai-live-studio/shared";
import {
  DEFAULT_WS_HOST,
  DEFAULT_WS_PORT,
  DEFAULT_RPC_PORT,
  PROTOCOL_VERSION,
  SERVER_VERSION,
} from "@aseprite-ai-live-studio/shared";

export function getRuntimeDir(): string {
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData && /^[\x00-\x7F]*$/.test(localAppData)) {
    return path.join(localAppData, "aseprite-ai-live-studio");
  }
  const tmp = os.tmpdir();
  return path.join(tmp, "aseprite-ai-live-studio");
}

export function getSessionFilePath(): string {
  return path.join(getRuntimeDir(), "session.json");
}

export function ensureRuntimeDir(): string {
  const dir = getRuntimeDir();
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function generateToken(): string {
  return crypto.randomBytes(32).toString("hex");
}

export function writeSessionAtomic(info: SessionInfo): void {
  const dir = ensureRuntimeDir();
  const target = path.join(dir, "session.json");
  const tmp = path.join(dir, `session.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(info, null, 2), "utf8");
  fs.renameSync(tmp, target);
}

export function readSession(): SessionInfo | null {
  try {
    const file = getSessionFilePath();
    if (!fs.existsSync(file)) return null;
    const raw = fs.readFileSync(file, "utf8");
    const parsed = JSON.parse(raw) as Partial<SessionInfo>;
    if (
      typeof parsed.token !== "string" ||
      typeof parsed.wsPort !== "number" ||
      typeof parsed.rpcPort !== "number"
    ) {
      return null;
    }
    return {
      protocolVersion: parsed.protocolVersion ?? PROTOCOL_VERSION,
      serverVersion: parsed.serverVersion ?? SERVER_VERSION,
      wsHost: parsed.wsHost ?? DEFAULT_WS_HOST,
      wsPort: parsed.wsPort ?? DEFAULT_WS_PORT,
      rpcPort: parsed.rpcPort ?? DEFAULT_RPC_PORT,
      token: parsed.token,
      bridgePid: parsed.bridgePid ?? 0,
      startedAt: parsed.startedAt ?? new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export function normalizeWinPath(p: string): string {
  const resolved = path.resolve(p);
  let real = resolved;
  try {
    real = fs.realpathSync.native(resolved);
  } catch {
    // file may not exist yet
  }
  return process.platform === "win32" ? real.toLowerCase() : real;
}

export function redactToken(text: string, token?: string): string {
  if (!token) return text;
  return text.split(token).join("[REDACTED]");
}
