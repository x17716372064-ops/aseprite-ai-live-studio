/**
 * Shared protocol constants and types between the MCP Server and Aseprite Lua Extension.
 */

export const DEFAULT_WS_HOST = "127.0.0.1";
export const DEFAULT_WS_PORT = 28475;
export const DEFAULT_RPC_PORT = 28476;
export const PROTOCOL_VERSION = "0.3.1";
export const SERVER_VERSION = "0.3.1";

export type BridgeMethod =
  | "studio.status"
  | "canvas.inspect"
  | "canvas.snapshot"
  | "snapshot.manage"
  | "draw.pixels"
  | "pixel.lint"
  | "palette.manage"
  | "layer.manage"
  | "frame.manage"
  | "export.sheet"
  | "lua.exec";

export interface SessionInfo {
  protocolVersion: string;
  serverVersion: string;
  wsHost: string;
  wsPort: number;
  rpcPort: number;
  token: string;
  bridgePid: number;
  startedAt: string;
}

export interface SpriteSummary {
  id: number;
  /** Compound key when multiple Aseprite instances are connected. */
  targetSpriteId: string;
  name: string;
  filename: string;
  width: number;
  height: number;
  colorMode: "rgb" | "indexed" | "grayscale" | "unknown";
  transparentColor: number;
  frameCount: number;
  layerCount: number;
  isModified: boolean;
}

export interface InstanceSummary {
  instanceId: string;
  connectionEpoch: number;
  appVersion: string;
  allowRemoteEdit: boolean;
  connectedAt: string;
  activeSpriteId?: number;
  sprites: SpriteSummary[];
}

export interface BridgeRequest {
  id: string;
  token: string;
  method: BridgeMethod;
  /** Target document id (`sprite.id` or `instanceId:spriteId`) or normalized file path. */
  targetSpriteId?: string;
  /** Optional Undo transaction name. Set to null for read-only calls or self-managed transactions. */
  transactionName?: string | null;
  /** Optional instruction budget override for lua.exec (debug.sethook). */
  maxInstructions?: number;
  /** Absolute epoch ms deadline; Lua drops expired requests instead of replaying after modal unblock. */
  deadlineMs?: number;
  params?: Record<string, unknown>;
}

export interface BridgeResponse {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: {
    code: string;
    message: string;
  };
}
