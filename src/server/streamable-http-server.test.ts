/**
 * Streamable HTTP (/mcp) 传输服务集成测试 (ADR-0019)
 *
 * 验证 /mcp 初始化与工具调用、强制 Header-only Bearer 鉴权（禁用 ?token=）、
 * 最小暴露面（/sse 返回 404）、最大会话数 503、请求体 413 限制及 DELETE 会话销毁级联清理。
 *
 * @author Ateng
 * @since 2026-12-23
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  ensureGlobalWebCrypto,
  startStreamableHttpServer,
  type RunningStreamableHttpServer,
} from "./streamable-http-server.js";

function createTestServerFactory(onCleanup?: () => void) {
  return () => {
    const server = new McpServer({
      name: "mcp-streamable-test",
      version: "1.0.0-test",
    });
    server.registerTool(
      "echo_test",
      {
        description: "回显测试",
        inputSchema: { msg: z.string().optional() },
      },
      async ({ msg }) => ({
        content: [{ type: "text", text: `ok:${msg ?? "pong"}` }],
      })
    );
    return {
      server,
      cleanup: onCleanup,
    };
  };
}

describe("Streamable HTTP (/mcp) 传输服务 (ADR-0019)", () => {
  let running: RunningStreamableHttpServer | undefined;

  afterEach(async () => {
    if (running) {
      await running.close();
      running = undefined;
    }
  });

  it("非回环绑定且未配置 authToken 应触发 Fail-Closed 熔断", async () => {
    await expect(
      startStreamableHttpServer({
        serverFactory: createTestServerFactory(),
        host: "0.0.0.0",
        port: 0,
      })
    ).rejects.toThrow(/安全熔断/);
  });

  it("应当强制 Header-only Bearer 鉴权（显式拒绝 ?token= 查询参数），且不暴露旧版 /sse 端点", async () => {
    running = await startStreamableHttpServer({
      serverFactory: createTestServerFactory(),
      host: "127.0.0.1",
      port: 0,
      authToken: "streamable-secret-token",
    });
    const baseUrl = `http://127.0.0.1:${running.port}`;

    // /health 免密健康探针
    const health = await fetch(`${baseUrl}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: "healthy" });

    // 不暴露旧版 /sse 与 /message
    expect((await fetch(`${baseUrl}/sse`)).status).toBe(404);
    expect((await fetch(`${baseUrl}/message`, { method: "POST" })).status).toBe(404);

    // 携带 ?token= 查询参数但缺 Bearer Header 必须返回 401 (ADR-0019)
    const queryAuthRes = await fetch(`${baseUrl}/mcp?token=streamable-secret-token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "test", version: "1.0.0" },
        },
      }),
    });
    expect(queryAuthRes.status).toBe(401);
  });

  it("应当完成完整 /mcp 初始化 -> 工具调用 -> DELETE 销毁会话并触发 cleanup 回调", async () => {
    const cleanupSpy = vi.fn();
    running = await startStreamableHttpServer({
      serverFactory: createTestServerFactory(cleanupSpy),
      host: "127.0.0.1",
      port: 0,
      authToken: "valid-token",
    });
    const baseUrl = `http://127.0.0.1:${running.port}`;

    // 1. Initialize
    const initRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: "Bearer valid-token",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "streamable-client", version: "1.0.0" },
        },
      }),
    });
    expect(initRes.status).toBe(200);
    const sessionId = initRes.headers.get("mcp-session-id");
    expect(sessionId).toBeTruthy();

    // 2. Call tool with Mcp-Session-Id
    const callRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: "Bearer valid-token",
        "Mcp-Session-Id": sessionId!,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "echo_test",
          arguments: { msg: "hello-mcp" },
        },
      }),
    });
    expect(callRes.status).toBe(200);
    const callText = await callRes.text();
    expect(callText).toContain("ok:hello-mcp");

    // 3. DELETE /mcp 显式销毁会话并验证级联清理
    const delRes = await fetch(`${baseUrl}/mcp`, {
      method: "DELETE",
      headers: {
        Authorization: "Bearer valid-token",
        "Mcp-Session-Id": sessionId!,
      },
    });
    expect([200, 204]).toContain(delRes.status);
    expect(cleanupSpy).toHaveBeenCalledTimes(1);

    // 销毁后再次访问应返回 404
    const afterDel = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: "Bearer valid-token",
        "Mcp-Session-Id": sessionId!,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
    });
    expect(afterDel.status).toBe(404);
  });

  it("应当执行最大并发会话数 503 与请求体超限 413 限流保护", async () => {
    running = await startStreamableHttpServer({
      serverFactory: createTestServerFactory(),
      host: "127.0.0.1",
      port: 0,
      maxSessions: 1,
      maxBodyBytes: 512,
    });
    const baseUrl = `http://127.0.0.1:${running.port}`;

    // 请求体超过 512 bytes -> 413
    const hugeRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ padding: "A".repeat(1024) }),
    });
    expect(hugeRes.status).toBe(413);

    const initBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "c1", version: "1.0" },
      },
    });

    // 第 1 个会话成功
    const r1 = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: initBody,
    });
    expect(r1.status).toBe(200);

    // 第 2 个会话触发 maxSessions=1 -> 503
    const r2 = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: initBody,
    });
    expect(r2.status).toBe(503);
  });

  it("Node 18 兼容垫片 ensureGlobalWebCrypto 在 globalThis.crypto 缺失时应自动补全 randomUUID", () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    try {
      Object.defineProperty(globalThis, "crypto", {
        value: undefined,
        configurable: true,
        writable: true,
      });
      expect(globalThis.crypto).toBeUndefined();

      ensureGlobalWebCrypto();
      expect(typeof globalThis.crypto?.randomUUID).toBe("function");
      expect(globalThis.crypto.randomUUID()).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
      );
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(globalThis, "crypto", originalDescriptor);
      }
    }
  });
});
