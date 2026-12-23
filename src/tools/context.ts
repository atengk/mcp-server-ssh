/**
 * MCP 工具模块化注册上下文与统一安全/审计/注解包装器 (ADR-0014 / ADR-0015 / ADR-0020)
 *
 * 集中收敛工具描述前缀修饰、MCP Tool Annotations 标注、readonly 安全模式门禁、
 * 全生命周期审计轨迹以及统一 JSON/错误响应格式化，消除入口文件样板重复。
 *
 * @author Ateng
 * @since 2026-12-23
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { AuditService } from "../audit/index.js";
import type { SSHConfigParser } from "../connection/config-parser.js";
import type { ConnectionPoolLike } from "../connection/pool.js";
import type { TargetResolver } from "../connection/target-resolver.js";
import { isToolAllowedInSecurityMode, type SecurityMode } from "../security/guard.js";
import type { BatchExecService } from "../services/batch-exec-service.js";
import type { ExecService } from "../services/exec-service.js";
import type { JobService } from "../services/job-service.js";
import type { SessionService } from "../services/session-service.js";
import type { SFTPService } from "../services/sftp-service.js";
import type { SystemService } from "../services/system-service.js";
import type { TunnelService } from "../services/tunnel-service.js";

/**
 * 所有工具模块共享的依赖上下文
 */
export interface ToolRegistrationContext {
  server: McpServer;
  serverName: string;
  securityMode: SecurityMode;
  pool: ConnectionPoolLike;
  configParser: SSHConfigParser;
  targetResolver: TargetResolver;
  auditService: AuditService;
  execService: ExecService;
  batchExecService: BatchExecService;
  sessionService: SessionService;
  sftpService: SFTPService;
  tunnelService: TunnelService;
  systemService: SystemService;
  jobService: JobService;
  allowedTargets?: string[];
  disableDynamicConnect: boolean;
}

/**
 * 统一构造 JSON 文本工具返回载荷
 */
export function jsonToolResult(payload: unknown, isError = false): CallToolResult {
  return {
    ...(isError ? { isError: true } : {}),
    content: [
      {
        type: "text",
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

/**
 * 统一构造语义化错误返回载荷
 */
export function errorToolResult(prefix: string, error: unknown): CallToolResult {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: `${prefix}: ${error instanceof Error ? error.message : String(error)}`,
      },
    ],
  };
}

/**
 * 构造可复用的 MCP 进度通知转发回调（统一供批量命令与流式目录传输工具复用）
 */
export function createProgressForwarder(
  extra: any
): ((info: { progress: number; total?: number; message?: string }) => void) | undefined {
  const progressToken = extra?._meta?.progressToken;
  if (progressToken === undefined || typeof extra?.sendNotification !== "function") {
    return undefined;
  }
  return ({ progress, total, message }) => {
    void extra
      .sendNotification({
        method: "notifications/progress",
        params: {
          progressToken,
          progress,
          ...(total !== undefined ? { total } : {}),
          ...(message ? { message } : {}),
        },
      })
      .catch(() => {});
  };
}

/**
 * 统一向 McpServer 注册单个受管工具（自动注入描述修饰、Tool Annotations、readonly 门禁与 Audit Trail）
 */
export function registerManagedTool(
  ctx: ToolRegistrationContext,
  def: {
    name: string;
    description: string;
    inputSchema?: Record<string, any>;
    annotations: ToolAnnotations;
    handler: (params: any, extra: any) => Promise<CallToolResult>;
  }
): void {
  const shouldDecorate = Boolean(ctx.serverName && ctx.serverName !== "mcp-server-ssh");
  const finalDescription = shouldDecorate ? `[${ctx.serverName}] ${def.description}` : def.description;

  const hasSchema = def.inputSchema && Object.keys(def.inputSchema).length > 0;

  ctx.server.registerTool(
    def.name,
    {
      description: finalDescription,
      ...(hasSchema ? { inputSchema: def.inputSchema } : {}),
      annotations: def.annotations,
    },
    async (argsOrExtra: any, maybeExtra?: any) => {
      const params: Record<string, unknown> = hasSchema ? (argsOrExtra ?? {}) : {};
      const extra = hasSchema ? maybeExtra : argsOrExtra;

      // ADR-0020: readonly 只读安全模式在工具调用入口前置硬拦截写/交互/作业/隧道工具
      if (!isToolAllowedInSecurityMode(def.name, ctx.securityMode)) {
        const blockMessage = `[MCP 安全守卫阻断] 当前服务运行在 readonly 只读安全模式 (MCP_SSH_SECURITY_MODE=readonly)，禁止调用变更/交互/隧道工具 "${def.name}"`;
        void ctx.auditService.log({
          level: "security",
          category: "safety",
          action: "readonly_mode_blocked",
          connectionId: params.connectionId as string | undefined,
          params,
          result: { status: "blocked", durationMs: 0, error: blockMessage },
          source: "mcp_tool",
        });
        return {
          isError: true,
          content: [{ type: "text", text: blockMessage }],
        };
      }

      return ctx.auditService.recordToolCall(def.name, params, async () =>
        def.handler(params, extra)
      );
    }
  );
}
