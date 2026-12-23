/**
 * SSH 端口转发隧道（-L / -R / SOCKS5）工具注册模块
 *
 * @author Ateng
 * @since 2026-12-23
 */

import {
  SSHForwardPortParamsSchema,
  SSHTunnelCloseParamsSchema,
} from "../types/tunnel.js";
import {
  errorToolResult,
  jsonToolResult,
  registerManagedTool,
  type ToolRegistrationContext,
} from "./context.js";

/**
 * 注册 ssh_forward_port、ssh_tunnel_list 与 ssh_tunnel_close 工具
 */
export function registerTunnelTools(ctx: ToolRegistrationContext): void {
  // 1. 建立端口转发隧道
  registerManagedTool(ctx, {
    name: "ssh_forward_port",
    description:
      "建立 SSH 端口转发隧道（支持 local 正向 -L、remote 反向 -R 与 socks5 动态代理 -D，内置回环安全约束与空闲超时释放防泄漏）",
    inputSchema: SSHForwardPortParamsSchema.shape,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    handler: async (params) => {
      try {
        const result = await ctx.tunnelService.openTunnel(params);
        return jsonToolResult({
          status: "listening",
          message: `端口转发隧道已成功启动，正在监听本地 ${result.localHost}:${result.localPort} -> 远程 ${result.remoteHost}:${result.remotePort}`,
          tunnel: result,
        });
      } catch (error) {
        return errorToolResult("建立端口转发隧道失败", error);
      }
    },
  });

  // 2. 列出活跃端口转发隧道
  registerManagedTool(ctx, {
    name: "ssh_tunnel_list",
    description: "列出当前所有活跃的端口转发隧道状态、端口映射与传输统计",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: async () => {
      const tunnels = ctx.tunnelService.listTunnels();
      return jsonToolResult({
        total: tunnels.length,
        tunnels,
      });
    },
  });

  // 3. 关闭端口转发隧道
  registerManagedTool(ctx, {
    name: "ssh_tunnel_close",
    description: "按标识符主动关闭指定的端口转发隧道并释放宿主机本地监听端口",
    inputSchema: SSHTunnelCloseParamsSchema.shape,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: async (params) => {
      const result = await ctx.tunnelService.closeTunnel(params);
      return jsonToolResult({
        status: result.closed ? "closed" : "not_found",
        tunnelId: result.tunnelId,
        message: result.closed
          ? `已成功关闭端口转发隧道 ${result.tunnelId}`
          : `未找到指定标识符的隧道 ${result.tunnelId}`,
      });
    },
  });
}
