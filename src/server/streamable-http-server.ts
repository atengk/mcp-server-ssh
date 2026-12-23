/**
 * 基于 Node 原生 HTTP 的标准 MCP Streamable HTTP 协议传输服务 (/mcp, ADR-0019)
 *
 * 仅暴露 /mcp、/health、/ping（不连带暴露旧版 /sse），强制 Header-only Bearer 鉴权（禁用 ?token=）、
 * Fail-Closed 外部暴露熔断、Origin 白名单、最大并发会话与请求体限流及会话级隔离资源回收。
 *
 * @author Ateng
 * @since 2026-12-23
 */

import crypto from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { assertFailClosedBinding, isLoopbackHost } from "../security/target-guard.js";
import {
  applyCorsHeaders,
  DEFAULT_HTTP_MAX_BODY_BYTES,
  DEFAULT_HTTP_MAX_SESSIONS,
  extractBearerHeaderToken,
  PayloadTooLargeError,
  readRequestBodyWithLimit,
  unwrapManagedServer,
  verifyAuthToken,
  type ManagedSessionServer,
} from "./http-common.js";

/**
 * 兼容 Node.js 18 运行时：@modelcontextprotocol/sdk 的 WebStandardStreamableHTTPServerTransport
 * 内部直接调用全局 crypto.randomUUID()，而 Node 18 默认未将 webcrypto 挂载至 globalThis。
 */
export function ensureGlobalWebCrypto(): void {
  if (typeof (globalThis as { crypto?: { randomUUID?: unknown } }).crypto?.randomUUID === "function") {
    return;
  }
  const webCrypto = crypto.webcrypto as unknown as Crypto;
  Object.defineProperty(globalThis, "crypto", {
    value:
      typeof (webCrypto as { randomUUID?: unknown })?.randomUUID === "function"
        ? webCrypto
        : { randomUUID: () => crypto.randomUUID() },
    configurable: true,
    writable: true,
  });
}

/**
 * Streamable HTTP 服务初始化配置选项
 */
export interface StreamableHttpServerOptions {
  serverFactory: () => McpServer | ManagedSessionServer;
  host?: string;
  port?: number;
  serviceVersion?: string;
  /** 强身份鉴权令牌（仅允许 Authorization: Bearer 请求头传递，禁用 URL query） */
  authToken?: string;
  /** 允许跨域请求的 Origin 白名单 */
  allowedOrigins?: string[];
  /** 最大并发活跃会话上限，默认 50 */
  maxSessions?: number;
  /** 单次 JSON-RPC POST 请求体最大字节数，默认 4MB */
  maxBodyBytes?: number;
}

/**
 * 正在运行的 Streamable HTTP 服务实例描述
 */
export interface RunningStreamableHttpServer {
  httpServer: http.Server;
  host: string;
  port: number;
  close: () => Promise<void>;
}

interface ActiveStreamableSession {
  transport: StreamableHTTPServerTransport;
  managed: ManagedSessionServer;
}

/**
 * 创建并启动 MCP Streamable HTTP 服务端 (/mcp 端点)
 *
 * @param options Streamable HTTP 启动选项
 * @return 包含监听信息与优雅停机控制的运行实例
 */
export async function startStreamableHttpServer(
  options: StreamableHttpServerOptions
): Promise<RunningStreamableHttpServer> {
  ensureGlobalWebCrypto();

  const host = options.host || "127.0.0.1";
  const targetPort = options.port !== undefined ? options.port : 8000;
  const maxSessions = options.maxSessions ?? DEFAULT_HTTP_MAX_SESSIONS;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_HTTP_MAX_BODY_BYTES;

  // ADR-0017 / ADR-0019: 外部网络绑定必须配置 Auth Token (Fail-Closed)
  assertFailClosedBinding(host, options.authToken);
  if (isLoopbackHost(host) && !options.authToken) {
    process.stderr.write(
      "[mcp-server-ssh] 安全告警: Streamable HTTP 服务绑定于回环地址且未配置 MCP_SSH_AUTH_TOKEN，仅建议用于本地开发测试\n"
    );
  }

  const sessions = new Map<string, ActiveStreamableSession>();

  const destroySession = async (sessionId: string): Promise<void> => {
    const entry = sessions.get(sessionId);
    if (!entry) return;
    sessions.delete(sessionId);
    if (entry.managed.cleanup) {
      try {
        await entry.managed.cleanup();
      } catch {}
    }
    try {
      await entry.managed.server.close();
    } catch {}
  };

  const httpServer = http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
    applyCorsHeaders(req, res, options.allowedOrigins, {
      allowDelete: true,
      allowSessionHeaders: true,
    });

    // 1. 处理 CORS 预检请求
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const reqUrl = req.url || "/";
    const parsedUrl = new URL(reqUrl, `http://${req.headers.host || "localhost"}`);
    const pathname = parsedUrl.pathname;

    // 2. 脱敏健康检查探针
    if ((pathname === "/health" || pathname === "/ping") && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "healthy" }));
      return;
    }

    // 3. 仅挂载 /mcp 端点（不连带暴露旧版 /sse 以最小化攻击面）
    if (pathname !== "/mcp") {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not Found");
      return;
    }

    // 4. 强制 Header-only Bearer 身份鉴权（严禁接受 ?token= 查询参数，杜绝日志泄露）
    if (options.authToken) {
      const token = extractBearerHeaderToken(req);
      if (!verifyAuthToken(token, options.authToken)) {
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end("Unauthorized: Streamable HTTP requires Authorization: Bearer <token> header");
        return;
      }
    }

    const rawSessionId = req.headers["mcp-session-id"];
    const sessionId = Array.isArray(rawSessionId) ? rawSessionId[0] : rawSessionId;

    // 5. POST /mcp: 初始化新会话或路由至既有会话
    if (req.method === "POST") {
      let parsedBody: unknown;
      try {
        const rawText = await readRequestBodyWithLimit(req, maxBodyBytes);
        parsedBody = rawText.trim().length > 0 ? JSON.parse(rawText) : undefined;
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          res.writeHead(413, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: err.message }, id: null }));
          return;
        }
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: { code: -32700, message: "Parse error: Invalid JSON payload" },
            id: null,
          })
        );
        return;
      }

      if (sessionId) {
        const existing = sessions.get(sessionId);
        if (!existing) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              error: { code: -32001, message: "Session not found" },
              id: null,
            })
          );
          return;
        }
        await existing.transport.handleRequest(req, res, parsedBody);
        return;
      }

      // 无 sessionId 时仅允许合法的 initialize 请求
      if (!isInitializeRequest(parsedBody)) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: { code: -32000, message: "Bad Request: Missing Mcp-Session-Id for non-initialize request" },
            id: null,
          })
        );
        return;
      }

      if (sessions.size >= maxSessions) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: {
              code: -32000,
              message: `Service Unavailable: 已达到最大并发网络会话上限 (${maxSessions})`,
            },
            id: null,
          })
        );
        return;
      }

      const managed = unwrapManagedServer(options.serverFactory());
      let createdSessionId: string | undefined;

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        onsessioninitialized: (sid) => {
          createdSessionId = sid;
          sessions.set(sid, { transport, managed });
        },
      });

      transport.onclose = () => {
        if (createdSessionId) {
          void destroySession(createdSessionId);
        }
      };

      try {
        await managed.server.connect(transport);
        await transport.handleRequest(req, res, parsedBody);
      } catch (err) {
        if (createdSessionId) {
          await destroySession(createdSessionId);
        } else if (managed.cleanup) {
          try {
            await managed.cleanup();
          } catch {}
        }
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "text/plain" });
          res.end(`处理 Streamable HTTP 初始化失败: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return;
    }

    // 6. GET /mcp (建立服务端推送 SSE 流) 与 DELETE /mcp (显式关闭会话)
    if (req.method === "GET" || req.method === "DELETE") {
      if (!sessionId) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("Bad Request: Missing Mcp-Session-Id header");
        return;
      }
      const existing = sessions.get(sessionId);
      if (!existing) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Session not found");
        return;
      }
      try {
        await existing.transport.handleRequest(req, res);
      } finally {
        if (req.method === "DELETE") {
          await destroySession(sessionId);
        }
      }
      return;
    }

    res.writeHead(405, { "Content-Type": "text/plain", Allow: "GET, POST, DELETE, OPTIONS" });
    res.end("Method Not Allowed");
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(targetPort, host, () => {
      httpServer.removeListener("error", reject);
      resolve();
    });
  });

  const address = httpServer.address();
  const actualPort = typeof address === "object" && address !== null ? address.port : targetPort;

  const close = async (): Promise<void> => {
    const entries = Array.from(sessions.entries());
    sessions.clear();
    for (const [, entry] of entries) {
      try {
        await entry.transport.close();
      } catch {}
      if (entry.managed.cleanup) {
        try {
          await entry.managed.cleanup();
        } catch {}
      }
      try {
        await entry.managed.server.close();
      } catch {}
    }

    if (typeof httpServer.closeAllConnections === "function") {
      httpServer.closeAllConnections();
    }

    await new Promise<void>((resolve) => {
      httpServer.close(() => {
        resolve();
      });
    });
  };

  return {
    httpServer,
    host,
    port: actualPort,
    close,
  };
}
