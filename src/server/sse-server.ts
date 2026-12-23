/**
 * 基于 Node 原生 HTTP 的轻量 MCP SSE 协议传输服务
 *
 * 具备常数时间鉴权、Fail-Closed 外部暴露熔断、Origin 白名单、并发会话上限、
 * 请求体体积限制与会话级隔离资源回收回调 (ADR-0017 / ADR-0019)。
 *
 * @author Ateng
 * @since 2026-10-04
 */

import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { assertFailClosedBinding, isLoopbackHost } from "../security/target-guard.js";
import {
  applyCorsHeaders,
  DEFAULT_HTTP_MAX_BODY_BYTES,
  DEFAULT_HTTP_MAX_SESSIONS,
  extractToken,
  PayloadTooLargeError,
  readRequestBodyWithLimit,
  unwrapManagedServer,
  verifyAuthToken,
  type ManagedSessionServer,
} from "./http-common.js";

export { assertFailClosedBinding, extractToken, isLoopbackHost, verifyAuthToken };
export type { ManagedSessionServer };

/**
 * SSE 服务初始化配置选项
 */
export interface SSEServerOptions {
  server?: McpServer;
  serverFactory?: () => McpServer | ManagedSessionServer;
  host?: string;
  port?: number;
  serviceVersion?: string;
  /**
   * SSE 共享身份鉴权令牌 (ADR-0017)
   */
  authToken?: string;
  /**
   * 允许跨域请求的来源 Origin 白名单列表 (ADR-0017)
   */
  allowedOrigins?: string[];
  /**
   * 最大并发活跃 SSE 会话上限 (ADR-0019，默认 50)
   */
  maxSessions?: number;
  /**
   * POST /message 单次请求体最大字节上限 (ADR-0019，默认 4MB)
   */
  maxBodyBytes?: number;
}

/**
 * 正在运行的 SSE HTTP 服务实例描述
 */
export interface RunningSSEServer {
  httpServer: http.Server;
  host: string;
  port: number;
  close: () => Promise<void>;
}

/**
 * 创建并启动 MCP SSE HTTP 服务器
 *
 * @param options SSE 启动参数
 * @return 包含监听信息与优雅停机控制的 RunningSSEServer 实例
 */
export async function startSSEServer(options: SSEServerOptions): Promise<RunningSSEServer> {
  const host = options.host || "127.0.0.1";
  const targetPort = options.port !== undefined ? options.port : 8000;
  const maxSessions = options.maxSessions ?? DEFAULT_HTTP_MAX_SESSIONS;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_HTTP_MAX_BODY_BYTES;

  // 外部网络绑定强制熔断 (Fail-Closed) 与本地回环告警 (ADR-0017)
  assertFailClosedBinding(host, options.authToken);
  if (isLoopbackHost(host) && !options.authToken) {
    process.stderr.write(
      "[mcp-server-ssh] 安全告警: 服务绑定于回环地址且未配置身份验证令牌 (MCP_SSH_AUTH_TOKEN)，仅建议用于本地开发测试\n"
    );
  }

  // 活跃会话与专属 MCP Server 实例及隔离资源回收句柄
  const activeTransports = new Map<string, SSEServerTransport>();
  const activeServers = new Map<string, ManagedSessionServer>();
  const keepaliveTimers = new Map<string, NodeJS.Timeout>();

  const cleanupSession = async (sessionId: string): Promise<void> => {
    const timer = keepaliveTimers.get(sessionId);
    if (timer) {
      clearInterval(timer);
      keepaliveTimers.delete(sessionId);
    }
    activeTransports.delete(sessionId);
    const managed = activeServers.get(sessionId);
    activeServers.delete(sessionId);

    if (managed) {
      if (managed.cleanup) {
        try {
          await managed.cleanup();
        } catch {}
      }
      if (options.serverFactory) {
        try {
          await managed.server.close();
        } catch {}
      }
    }
  };

  const httpServer = http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
    applyCorsHeaders(req, res, options.allowedOrigins);

    // 1. 处理 CORS 预检请求
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const reqUrl = req.url || "/";
    const parsedUrl = new URL(reqUrl, `http://${req.headers.host || "localhost"}`);
    const pathname = parsedUrl.pathname;

    // 2. 健康检查探针端点 (脱敏最小化响应)
    if ((pathname === "/health" || pathname === "/ping") && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "healthy" }));
      return;
    }

    // 3. 身份鉴权拦截守卫 (针对 /sse 与 /message)
    if (pathname === "/sse" || pathname === "/message") {
      if (options.authToken) {
        const token = extractToken(req, parsedUrl);
        if (!verifyAuthToken(token, options.authToken)) {
          res.writeHead(401, { "Content-Type": "text/plain" });
          res.end("Unauthorized: Invalid or missing authentication token");
          return;
        }
      }
    }

    // 4. 建立 SSE 长轮询事件流端点 (/sse)
    if (pathname === "/sse" && req.method === "GET") {
      if (activeTransports.size >= maxSessions) {
        res.writeHead(503, { "Content-Type": "text/plain" });
        res.end(`Service Unavailable: 已达到最大并发网络会话上限 (${maxSessions})`);
        return;
      }

      try {
        const transport = new SSEServerTransport("/message", res);
        const sessionId = transport.sessionId;

        const managed: ManagedSessionServer | undefined = options.serverFactory
          ? unwrapManagedServer(options.serverFactory())
          : options.server
          ? { server: options.server }
          : undefined;

        if (!managed) {
          throw new Error("启动 SSE 服务失败：未提供 server 或 serverFactory 实例");
        }

        activeTransports.set(sessionId, transport);
        activeServers.set(sessionId, managed);

        // SSE 心跳注释帧保活（25s），防止反向代理或负载均衡器因空闲强掐长连接
        const keepalive = setInterval(() => {
          if (!res.writableEnded) {
            try {
              res.write(": keepalive\n\n");
            } catch {}
          }
        }, 25_000);
        if (typeof keepalive.unref === "function") {
          keepalive.unref();
        }
        keepaliveTimers.set(sessionId, keepalive);

        transport.onclose = async () => {
          await cleanupSession(sessionId);
        };

        await managed.server.connect(transport);
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "text/plain" });
          res.end(`建立 SSE 流失败: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return;
    }

    // 5. 接收客户端 JSON-RPC 消息端点 (/message) — 使用流式字节上限守卫兼容 Content-Length 与 Transfer-Encoding: chunked
    if (pathname === "/message" && req.method === "POST") {
      const sessionId = parsedUrl.searchParams.get("sessionId");
      if (!sessionId || !activeTransports.has(sessionId)) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("会话不存在或已关闭 (Session not found)");
        return;
      }

      let parsedBody: unknown;
      try {
        const rawBody = await readRequestBodyWithLimit(req, maxBodyBytes);
        parsedBody = rawBody.trim().length > 0 ? JSON.parse(rawBody) : undefined;
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          res.writeHead(413, { "Content-Type": "text/plain" });
          res.end(`Payload Too Large: ${err.message}`);
          return;
        }
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("Bad Request: Invalid JSON payload");
        return;
      }

      const transport = activeTransports.get(sessionId)!;
      try {
        await transport.handlePostMessage(req, res, parsedBody);
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "text/plain" });
          res.end(`处理消息失败: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return;
    }

    // 6. 兜底未匹配路由
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not Found");
  });

  // 启动 HTTP 服务监听
  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(targetPort, host, () => {
      httpServer.removeListener("error", reject);
      resolve();
    });
  });

  const address = httpServer.address();
  const actualPort = typeof address === "object" && address !== null ? address.port : targetPort;

  // 优雅停机控制器
  const close = async (): Promise<void> => {
    for (const timer of keepaliveTimers.values()) {
      clearInterval(timer);
    }
    keepaliveTimers.clear();

    const transportList = Array.from(activeTransports.values());
    activeTransports.clear();
    for (const transport of transportList) {
      try {
        await transport.close();
      } catch {}
    }

    const sessionEntries = Array.from(activeServers.values());
    activeServers.clear();
    for (const managed of sessionEntries) {
      if (managed.cleanup) {
        try {
          await managed.cleanup();
        } catch {}
      }
      if (options.serverFactory) {
        try {
          await managed.server.close();
        } catch {}
      }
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
