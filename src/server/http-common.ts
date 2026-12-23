/**
 * HTTP 网络传输通用安全组件（常数时间鉴权、CORS 白名单、请求体限流）
 *
 * 供传统 SSE 服务 (ADR-0017) 与 Streamable HTTP 服务 (ADR-0019) 共享复用。
 *
 * @author Ateng
 * @since 2026-12-23
 */

import crypto from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/**
 * 单个网络会话创建的 McpServer 与可选资源清理句柄
 */
export interface ManagedSessionServer {
  server: McpServer;
  cleanup?: () => Promise<void> | void;
}

/**
 * 识别 serverFactory 返回值为纯 McpServer 或带 cleanup 的包装对象
 */
export function unwrapManagedServer(
  created: McpServer | ManagedSessionServer
): ManagedSessionServer {
  if (created && typeof created === "object" && "server" in created && "connect" in (created as any).server) {
    return created as ManagedSessionServer;
  }
  return { server: created as McpServer };
}

/**
 * 默认最大并发 HTTP 客户端会话数
 */
export const DEFAULT_HTTP_MAX_SESSIONS = 50;

/**
 * 默认单次 HTTP 请求体最大字节数：4MB
 */
export const DEFAULT_HTTP_MAX_BODY_BYTES = 4 * 1024 * 1024;

/**
 * 使用常数时间比对验证身份鉴权令牌，防御时序侧信道攻击 (ADR-0017)
 *
 * 通过双重 SHA-256 哈希确保输入被压缩为固定 32 字节后调用 crypto.timingSafeEqual
 *
 * @param providedToken 客户端请求携带的 Token
 * @param expectedToken 服务端配置的期望 Token
 * @return 令牌一致时返回 true，否则返回 false
 */
export function verifyAuthToken(providedToken: string | undefined, expectedToken: string): boolean {
  if (!providedToken || typeof providedToken !== "string") {
    return false;
  }
  const hashProvided = crypto.createHash("sha256").update(providedToken).digest();
  const hashExpected = crypto.createHash("sha256").update(expectedToken).digest();
  return crypto.timingSafeEqual(hashProvided, hashExpected);
}

/**
 * 仅从 HTTP Authorization Bearer 请求头提取鉴权令牌（专用于 Streamable HTTP，禁用 Query 泄露，ADR-0019）
 *
 * @param req HTTP 入站请求
 * @return 提取到的 Bearer Token 字符串，未携带时返回 undefined
 */
export function extractBearerHeaderToken(req: IncomingMessage): string | undefined {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.trim().toLowerCase().startsWith("bearer ")) {
    const token = authHeader.trim().slice(7).trim();
    return token !== "" ? token : undefined;
  }
  return undefined;
}

/**
 * 从 HTTP 请求头或 URL 查询参数中提取 Bearer / Query Token（用于传统 SSE 兼容 EventSource，ADR-0017）
 *
 * @param req HTTP 入站请求
 * @param parsedUrl 解析后的 URL 对象
 * @return 提取到的 Token 字符串，未携带时返回 undefined
 */
export function extractToken(req: IncomingMessage, parsedUrl: URL): string | undefined {
  const headerToken = extractBearerHeaderToken(req);
  if (headerToken) {
    return headerToken;
  }
  const queryToken = parsedUrl.searchParams.get("token");
  if (queryToken && queryToken.trim() !== "") {
    return queryToken.trim();
  }
  return undefined;
}

/**
 * 根据 Origin 白名单安全写入 CORS 标头 (彻底废除通配符 *) (ADR-0017 / ADR-0019)
 *
 * @param req HTTP 请求对象
 * @param res HTTP 响应对象
 * @param allowedOrigins 允许的来源白名单
 * @param options 可选附加 CORS 标头（如 Streamable HTTP 所需的 Mcp-Session-Id）
 */
export function applyCorsHeaders(
  req: IncomingMessage,
  res: ServerResponse,
  allowedOrigins?: string[],
  options?: { allowDelete?: boolean; allowSessionHeaders?: boolean }
): void {
  const origin = req.headers.origin;
  if (!origin || !allowedOrigins || allowedOrigins.length === 0) {
    return;
  }
  if (allowedOrigins.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader(
      "Access-Control-Allow-Methods",
      options?.allowDelete ? "GET, POST, DELETE, OPTIONS, HEAD" : "GET, POST, OPTIONS, HEAD"
    );
    res.setHeader(
      "Access-Control-Allow-Headers",
      options?.allowSessionHeaders
        ? "Content-Type, Authorization, Accept, Mcp-Session-Id, MCP-Protocol-Version"
        : "Content-Type, Authorization, Accept"
    );
    if (options?.allowSessionHeaders) {
      res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");
    }
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Vary", "Origin");
  }
}

/**
 * 请求体体积超限专用异常
 */
export class PayloadTooLargeError extends Error {
  public readonly maxBytes: number;

  public constructor(maxBytes: number) {
    super(`请求体超出允许上限 (${maxBytes} bytes)`);
    this.name = "PayloadTooLargeError";
    this.maxBytes = maxBytes;
  }
}

/**
 * 带严格字节上限守卫地读取 HTTP 请求体文本（防范大包内存耗尽 DoS）
 *
 * @param req HTTP 入站请求
 * @param maxBytes 允许的最大字节数
 * @return 完整请求体 UTF-8 文本
 * @throws 当 Content-Length 或实际流字节数超过 maxBytes 时抛出 PayloadTooLargeError
 */
export function readRequestBodyWithLimit(req: IncomingMessage, maxBytes: number): Promise<string> {
  const contentLengthHeader = req.headers["content-length"];
  if (contentLengthHeader) {
    const declared = Number.parseInt(String(contentLengthHeader), 10);
    if (!Number.isNaN(declared) && declared > maxBytes) {
      return Promise.reject(new PayloadTooLargeError(maxBytes));
    }
  }

  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    req.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        settled = true;
        req.pause();
        reject(new PayloadTooLargeError(maxBytes));
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks).toString("utf-8"));
      }
    });

    req.on("error", (err: Error) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}
