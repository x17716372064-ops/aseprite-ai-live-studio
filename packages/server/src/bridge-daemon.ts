import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import {
  DEFAULT_WS_HOST,
  DEFAULT_WS_PORT,
  DEFAULT_RPC_PORT,
  PROTOCOL_VERSION,
  SERVER_VERSION,
  type BridgeMethod,
  type BridgeRequest,
  type BridgeResponse,
  type InstanceSummary,
  type SessionInfo,
} from "@aseprite-ai-live-studio/shared";
import { generateToken, getRuntimeDir, writeSessionAtomic, redactToken } from "./session.js";

const IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const MAX_PREVIEW_FILES = 40;
const MAX_SNAPSHOT_BYTES = 512 * 1024 * 1024;

function cleanupTempArtifacts(): void {
  const rt = getRuntimeDir();
  // Keep newest MAX_PREVIEW_FILES previews.
  try {
    const prevDir = path.join(rt, "previews");
    if (fs.existsSync(prevDir)) {
      const files = fs
        .readdirSync(prevDir)
        .map((n) => {
          const full = path.join(prevDir, n);
          return { full, mtime: fs.statSync(full).mtimeMs };
        })
        .sort((a, b) => b.mtime - a.mtime);
      for (const f of files.slice(MAX_PREVIEW_FILES)) {
        try { fs.unlinkSync(f.full); } catch {}
      }
    }
  } catch {}

  // Enforce LRU cap on disk snapshots.
  try {
    const snapRoot = path.join(rt, "snapshots");
    if (fs.existsSync(snapRoot)) {
      const all: Array<{ full: string; mtime: number; size: number }> = [];
      const walk = (d: string) => {
        for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
          const full = path.join(d, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (entry.name.endsWith(".aseprite")) {
            const st = fs.statSync(full);
            all.push({ full, mtime: st.mtimeMs, size: st.size });
          }
        }
      };
      walk(snapRoot);
      all.sort((a, b) => a.mtime - b.mtime);
      let total = all.reduce((s, x) => s + x.size, 0);
      for (const f of all) {
        if (total <= MAX_SNAPSHOT_BYTES) break;
        try {
          fs.unlinkSync(f.full);
          total -= f.size;
        } catch {}
      }
    }
  } catch {}
}

interface ConnectedClient {
  instanceId: string;
  clientInstanceId: string;
  connectionEpoch: number;
  ws: WebSocket;
  appVersion: string;
  allowRemoteEdit: boolean;
  connectedAt: string;
  lastSeen: number;
  summary: InstanceSummary;
}

interface PendingRequest {
  id: string;
  instanceId: string;
  method: BridgeMethod;
  isReadOnly: boolean;
  deadlineMs: number;
  timer: NodeJS.Timeout;
  resolve: (res: BridgeResponse) => void;
}

function isReadOnlyMethod(method: BridgeMethod): boolean {
  return (
    method === "studio.status" ||
    method === "canvas.inspect" ||
    method === "canvas.snapshot" ||
    method === "pixel.lint" ||
    method === "export.sheet"
  );
}

function isValidToken(provided: unknown, expected: string): boolean {
  if (typeof provided !== "string") return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

class AsepriteBridgeDaemon {
  private readonly token = generateToken();
  private readonly wsHost = DEFAULT_WS_HOST;
  private readonly wsPort = Number(process.env.ASEPRITE_BRIDGE_WS_PORT ?? DEFAULT_WS_PORT);
  private readonly rpcPort = Number(process.env.ASEPRITE_BRIDGE_RPC_PORT ?? DEFAULT_RPC_PORT);

  private wss: WebSocketServer | null = null;
  private rpcServer: http.Server | null = null;
  private clients = new Map<string, ConnectedClient>();
  private pending = new Map<string, PendingRequest>();
  private spriteQueues = new Map<string, Promise<unknown>>();
  private epochCounter = 0;
  private lastActivity = Date.now();
  private idleTimer: NodeJS.Timeout | null = null;

  private log(msg: string): void {
    const safe = redactToken(msg, this.token);
    process.stderr.write(`[bridge] ${new Date().toISOString()} ${safe}\n`);
  }

  public async start(): Promise<void> {
    await this.startWebSocketServer();
    await this.startRpcServer();

    const session: SessionInfo = {
      protocolVersion: PROTOCOL_VERSION,
      serverVersion: SERVER_VERSION,
      wsHost: this.wsHost,
      wsPort: this.wsPort,
      rpcPort: this.rpcPort,
      token: this.token,
      bridgePid: process.pid,
      startedAt: new Date().toISOString(),
    };
    writeSessionAtomic(session);
    cleanupTempArtifacts();

    this.idleTimer = setInterval(() => {
      cleanupTempArtifacts();
      if (
        this.clients.size === 0 &&
        this.pending.size === 0 &&
        Date.now() - this.lastActivity > IDLE_TIMEOUT_MS
      ) {
        this.log("idle timeout reached, shutting down");
        this.shutdown(0);
      }
    }, 30_000);
    this.idleTimer.unref();

    this.log(`started ws://${this.wsHost}:${this.wsPort} rpc=http://${this.wsHost}:${this.rpcPort}`);
  }

  private startWebSocketServer(): Promise<void> {
    return new Promise((resolve, reject) => {
      const wss = new WebSocketServer({
        host: this.wsHost,
        port: this.wsPort,
        perMessageDeflate: false,
        verifyClient: (info, cb) => {
          // Reject browser cross-site Origin headers to prevent CSWSH -> RCE.
          // Aseprite's built-in WebSocket client sends Origin matching its own target URL.
          const origin = info.req.headers.origin;
          const allowedOrigins = new Set([
            `ws://${this.wsHost}:${this.wsPort}`,
            `http://${this.wsHost}:${this.wsPort}`,
          ]);
          if (origin && origin.length > 0 && !allowedOrigins.has(origin)) {
            this.log(`rejected WS connection with Origin=${origin}`);
            cb(false, 403, "Origin not allowed");
            return;
          }
          cb(true);
        },
      });

      wss.once("error", reject);
      wss.once("listening", () => {
        this.wss = wss;
        wss.on("connection", (ws) => this.handleWsConnection(ws));
        resolve();
      });
    });
  }

  private handleWsConnection(ws: WebSocket): void {
    let boundClient: ConnectedClient | null = null;
    this.lastActivity = Date.now();

    ws.on("message", (raw) => {
      this.lastActivity = Date.now();
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      } catch {
        ws.close(1003, "Invalid JSON");
        return;
      }

      if (msg.type === "hello") {
        if (!isValidToken(msg.token, this.token)) {
          this.log("rejected WS hello: invalid token");
          ws.send(JSON.stringify({ type: "error", code: "UNAUTHORIZED", message: "Invalid token" }));
          ws.close(4001, "Unauthorized");
          return;
        }

        const clientInstanceId =
          typeof msg.clientInstanceId === "string" && msg.clientInstanceId.length > 0
            ? msg.clientInstanceId
            : `inst-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;

        // Kick stale connection from the same Aseprite process (hot-reload safety).
        const existing = this.clients.get(clientInstanceId);
        if (existing && existing.ws !== ws) {
          this.log(`kicking stale WS client ${clientInstanceId}`);
          try {
            existing.ws.close(4002, "Replaced by new connection");
          } catch {
            // ignore
          }
          this.clients.delete(clientInstanceId);
        }

        this.epochCounter += 1;
        const instanceId = clientInstanceId;
        const appVersion = typeof msg.appVersion === "string" ? msg.appVersion : "unknown";
        const allowRemoteEdit = Boolean(msg.allowRemoteEdit);
        const now = new Date().toISOString();

        boundClient = {
          instanceId,
          clientInstanceId,
          connectionEpoch: this.epochCounter,
          ws,
          appVersion,
          allowRemoteEdit,
          connectedAt: now,
          lastSeen: Date.now(),
          summary: {
            instanceId,
            connectionEpoch: this.epochCounter,
            appVersion,
            allowRemoteEdit,
            connectedAt: now,
            sprites: [],
          },
        };
        this.clients.set(instanceId, boundClient);
        this.log(`Aseprite connected: ${instanceId} (v${appVersion}, epoch=${this.epochCounter})`);

        ws.send(
          JSON.stringify({
            type: "welcome",
            protocolVersion: PROTOCOL_VERSION,
            serverVersion: SERVER_VERSION,
            instanceId,
            connectionEpoch: this.epochCounter,
          })
        );
        return;
      }

      if (!boundClient) {
        ws.close(4001, "Must send hello first");
        return;
      }

      boundClient.lastSeen = Date.now();

      if (msg.type === "heartbeat") {
        if (typeof msg.allowRemoteEdit === "boolean") {
          boundClient.allowRemoteEdit = msg.allowRemoteEdit;
          boundClient.summary.allowRemoteEdit = msg.allowRemoteEdit;
        }
        return;
      }

      if (msg.type === "response" && typeof msg.id === "string") {
        const pending = this.pending.get(msg.id);
        if (!pending) {
          // Expired or already resolved; ignore cleanly.
          return;
        }
        this.pending.delete(msg.id);
        clearTimeout(pending.timer);
        pending.resolve({
          id: msg.id,
          ok: Boolean(msg.ok),
          result: msg.result,
          error: msg.error as BridgeResponse["error"],
        });
      }
    });

    ws.on("close", () => {
      const isActiveSocket = boundClient && this.clients.get(boundClient.instanceId)?.ws === ws;
      if (!isActiveSocket || !boundClient) {
        return;
      }
      const closedId = boundClient.instanceId;
      this.clients.delete(closedId);
      this.log(`Aseprite disconnected: ${closedId}`);
      // Only reject pending calls belonging to THIS closed active instance.
      for (const [id, req] of this.pending.entries()) {
        if (req.instanceId !== closedId) continue;
        this.pending.delete(id);
        clearTimeout(req.timer);
        req.resolve({
          id,
          ok: false,
          error: {
            code: req.isReadOnly ? "DISCONNECTED" : "UNKNOWN_OUTCOME",
            message: req.isReadOnly
              ? "Aseprite disconnected during read request"
              : "Aseprite disconnected before confirming write outcome. Inspect canvas before retrying.",
          },
        });
      }
    });
  }

  private startRpcServer(): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        this.lastActivity = Date.now();
        res.setHeader("Content-Type", "application/json; charset=utf-8");

        if (req.method === "GET" && req.url === "/health") {
          res.writeHead(200);
          res.end(
            JSON.stringify({
              ok: true,
              protocolVersion: PROTOCOL_VERSION,
              serverVersion: SERVER_VERSION,
              connectedInstances: this.clients.size,
              pendingRequests: this.pending.size,
            })
          );
          return;
        }

        if (req.method === "POST" && req.url === "/rpc") {
          const authHeader = req.headers["x-bridge-token"];
          if (!isValidToken(authHeader, this.token)) {
            res.writeHead(401);
            res.end(JSON.stringify({ ok: false, error: { code: "UNAUTHORIZED", message: "Invalid bridge token" } }));
            return;
          }

          let body = "";
          req.on("data", (chunk) => {
            body += chunk.toString("utf8");
          });
          req.on("end", async () => {
            try {
              const payload = JSON.parse(body) as Omit<BridgeRequest, "token"> & { timeoutMs?: number };
              const response = await this.dispatch(payload);
              res.writeHead(200);
              res.end(JSON.stringify(response));
            } catch (err) {
              res.writeHead(400);
              res.end(
                JSON.stringify({
                  ok: false,
                  error: { code: "BAD_REQUEST", message: err instanceof Error ? err.message : String(err) },
                })
              );
            }
          });
          return;
        }

        res.writeHead(404);
        res.end(JSON.stringify({ ok: false, error: { code: "NOT_FOUND", message: "Route not found" } }));
      });

      server.once("error", reject);
      server.listen(this.rpcPort, this.wsHost, () => {
        this.rpcServer = server;
        resolve();
      });
    });
  }

  private resolveClient(targetSpriteId?: string): { client?: ConnectedClient; error?: BridgeResponse["error"] } {
    if (this.clients.size === 0) {
      return {
        error: {
          code: "NO_ASEPRITE_CONNECTED",
          message: "No Aseprite extension is connected. Open Aseprite with AI Live Studio enabled.",
        },
      };
    }

    if (targetSpriteId && targetSpriteId.includes(":")) {
      const idx = targetSpriteId.indexOf(":");
      const instId = targetSpriteId.slice(0, idx);
      const client = this.clients.get(instId);
      if (client) return { client };
      return {
        error: {
          code: "INSTANCE_NOT_FOUND",
          message: `Aseprite instance '${instId}' not found. Connected: ${[...this.clients.keys()].join(", ")}`,
        },
      };
    }

    if (this.clients.size === 1) {
      return { client: [...this.clients.values()][0] };
    }

    return {
      error: {
        code: "AMBIGUOUS_INSTANCE",
        message: `Multiple Aseprite instances connected (${[...this.clients.keys()].join(
          ", "
        )}). Specify targetSpriteId as '<instanceId>:<spriteId>'.`,
      },
    };
  }

  private async dispatch(
    payload: Omit<BridgeRequest, "token"> & { timeoutMs?: number }
  ): Promise<BridgeResponse> {
    const id = payload.id || crypto.randomUUID();
    const method = payload.method;

    // Special aggregate status when multiple instances exist or none are connected.
    if (method === "studio.status" && !payload.targetSpriteId && this.clients.size !== 1) {
      const instances = [...this.clients.values()].map((c) => c.summary);
      return {
        id,
        ok: true,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          serverVersion: SERVER_VERSION,
          connectedInstances: instances.length,
          instances,
        },
      };
    }

    const { client, error } = this.resolveClient(payload.targetSpriteId);
    if (!client) {
      return { id, ok: false, error };
    }

    if (!isReadOnlyMethod(method) && !client.allowRemoteEdit) {
      return {
        id,
        ok: false,
        error: {
          code: "REMOTE_EDIT_DISABLED",
          message: "Remote editing is disabled in Aseprite. Enable it from File > Scripts > AI 实时控制面板.",
        },
      };
    }

    const queueKey = `${client.instanceId}:${payload.targetSpriteId ?? "default"}`;
    const previous = this.spriteQueues.get(queueKey) ?? Promise.resolve();
    const run = async (): Promise<BridgeResponse> => {
      return this.sendAndWait(client, {
        ...payload,
        id,
        token: this.token,
        deadlineMs: Date.now() + (payload.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS),
      });
    };

    const next = previous.then(run, run);
    this.spriteQueues.set(
      queueKey,
      next.finally(() => {
        if (this.spriteQueues.get(queueKey) === next) {
          this.spriteQueues.delete(queueKey);
        }
      })
    );
    return next;
  }

  private sendAndWait(client: ConnectedClient, req: BridgeRequest): Promise<BridgeResponse> {
    return new Promise((resolve) => {
      if (client.ws.readyState !== WebSocket.OPEN) {
        resolve({
          id: req.id,
          ok: false,
          error: { code: "DISCONNECTED", message: "Aseprite WebSocket is not open" },
        });
        return;
      }

      const timeoutMs = Math.max(500, (req.deadlineMs ?? Date.now() + DEFAULT_REQUEST_TIMEOUT_MS) - Date.now());
      const timer = setTimeout(() => {
        if (!this.pending.has(req.id)) return;
        this.pending.delete(req.id);
        resolve({
          id: req.id,
          ok: false,
          error: {
            code: "TIMEOUT",
            message: `Request timed out after ${timeoutMs}ms (Aseprite may have a modal dialog open).`,
          },
        });
      }, timeoutMs);

      this.pending.set(req.id, {
        id: req.id,
        instanceId: client.instanceId,
        method: req.method,
        isReadOnly: isReadOnlyMethod(req.method),
        deadlineMs: req.deadlineMs ?? Date.now() + timeoutMs,
        timer,
        resolve,
      });

      const wireMsg = {
        type: "request",
        id: req.id,
        method: req.method,
        targetSpriteId: req.targetSpriteId,
        transactionName: req.transactionName,
        maxInstructions: req.maxInstructions,
        deadlineMs: req.deadlineMs,
        params: req.params ?? {},
      };
      client.ws.send(JSON.stringify(wireMsg));
    });
  }

  private shutdown(code: number): void {
    if (this.idleTimer) clearInterval(this.idleTimer);
    try {
      this.wss?.close();
    } catch {
      // ignore
    }
    try {
      this.rpcServer?.close();
    } catch {
      // ignore
    }
    process.exit(code);
  }
}

const daemon = new AsepriteBridgeDaemon();
daemon.start().catch((err) => {
  process.stderr.write(`[bridge] fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
