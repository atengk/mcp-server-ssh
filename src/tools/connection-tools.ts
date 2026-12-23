/**
 * SSH 连接管理与统一目标发现工具注册模块
 *
 * @author Ateng
 * @since 2026-12-23
 */

import { z } from "zod";
import { SERVICE_VERSION } from "../cli/index.js";
import { validateConnectionTarget } from "../security/target-guard.js";
import {
  SSHConnectParamsSchema,
  SSHDisconnectParamsSchema,
} from "../types/connection.js";
import {
  errorToolResult,
  jsonToolResult,
  registerManagedTool,
  type ToolRegistrationContext,
} from "./context.js";

/**
 * 注册心跳、建连、断连与统一目标发现工具集
 */
export function registerConnectionTools(ctx: ToolRegistrationContext): void {
  // 1. 基础心跳与连通性检测
  registerManagedTool(ctx, {
    name: "ssh_ping",
    description: "测试 SSH MCP 服务的存活状态、版本信息与通信延迟",
    inputSchema: {
      message: z.string().optional().describe("回显自定义消息内容"),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: async ({ message }) =>
      jsonToolResult({
        status: "ok",
        service: "mcp-server-ssh",
        version: SERVICE_VERSION,
        echo: message ?? "pong",
        timestamp: new Date().toISOString(),
      }),
  });

  // 2. 建立/载入 SSH 连接
  registerManagedTool(ctx, {
    name: "ssh_connect",
    description: "建立新的 SSH 主机连接，或依据本地 ~/.ssh/config 别名载入配置",
    inputSchema: SSHConnectParamsSchema.shape,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    handler: async (params) => {
      try {
        // 严格与 ConnectionPool.resolveEffectiveParams 对齐：显式 host/port/proxyJump 覆盖优先于别名，
        // 且仅在未传入任意目标覆盖参数时才授予 isConfigAlias 豁免，彻底杜绝借别名覆盖绕过白名单或禁动态建连
        const aliasConfig = params.sshConfigAlias
          ? ctx.configParser.resolveHost(params.sshConfigAlias)
          : null;
        const hasHostOverride = Boolean(params.host && (!aliasConfig || params.host !== aliasConfig.host));
        const hasPortOverride =
          params.port !== undefined && (!aliasConfig || params.port !== (aliasConfig.port ?? 22));
        const hasJumpOverride = Boolean(
          params.proxyJump && (!aliasConfig || params.proxyJump !== aliasConfig.proxyJump)
        );
        const isPureConfigAlias = Boolean(
          aliasConfig && !hasHostOverride && !hasPortOverride && !hasJumpOverride
        );

        const targetHost = params.host ?? aliasConfig?.host ?? "";
        const targetPort = params.port ?? aliasConfig?.port ?? 22;
        const jumpHost = params.proxyJump ?? aliasConfig?.proxyJump;

        validateConnectionTarget(targetHost, targetPort, jumpHost, {
          allowedTargets: ctx.allowedTargets,
          disableDynamicConnect: ctx.disableDynamicConnect,
          isConfigAlias: isPureConfigAlias,
        });

        const info = await ctx.pool.connect(params);
        return jsonToolResult({
          status: "connected",
          message: `成功连接至主机 ${info.host}:${info.port} (${info.username})`,
          connection: info,
        });
      } catch (error) {
        return errorToolResult("SSH 连接建立失败", error);
      }
    },
  });

  // 3. 断开 SSH 连接
  registerManagedTool(ctx, {
    name: "ssh_disconnect",
    description: "断开并关闭指定的 SSH 物理网络连接",
    inputSchema: SSHDisconnectParamsSchema.shape,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: async ({ connectionId }) => {
      try {
        const success = await ctx.pool.disconnect(connectionId);
        return jsonToolResult({
          status: success ? "disconnected" : "not_found",
          connectionId,
          message: success
            ? `已成功断开连接 ${connectionId}`
            : `未找到指定标识的连接 ${connectionId}`,
        });
      } catch (error) {
        return errorToolResult("SSH 连接断开失败", error);
      }
    },
  });

  // 4. 统一目标发现工具 (推荐)
  registerManagedTool(ctx, {
    name: "ssh_list_targets",
    description: "统一目标发现视图：一次性聚合返回当前已连接活跃节点与本地 ~/.ssh/config 预设主机清单",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: async () => jsonToolResult(ctx.targetResolver.discoverTargets()),
  });

  // 5. 列出活跃连接 (向后兼容)
  registerManagedTool(ctx, {
    name: "ssh_list_connections",
    description:
      "[Deprecated] 列出当前所有已建立且存活的 SSH 连接与默认路由状态（建议使用更全面的 ssh_list_targets）",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: async () => {
      const connections = ctx.pool.listConnections();
      const lastError = ctx.pool.getLastConnectionError();
      return jsonToolResult({
        total: connections.length,
        connections,
        ...(lastError ? { lastError } : {}),
      });
    },
  });

  // 6. 列出本机预设主机别名 (向后兼容)
  registerManagedTool(ctx, {
    name: "ssh_list_config_hosts",
    description:
      "[Deprecated] 读取并列出本地 ~/.ssh/config 中解析到的所有 Host 别名与基本配置（建议使用更全面的 ssh_list_targets）",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: async () => {
      const hosts = ctx.configParser.listHosts();
      return jsonToolResult({
        total: hosts.length,
        hosts,
      });
    },
  });
}
