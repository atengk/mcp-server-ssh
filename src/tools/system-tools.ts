/**
 * 远程 Linux 系统只读巡检探针工具注册模块
 *
 * @author Ateng
 * @since 2026-12-23
 */

import { SSHSystemInfoParamsSchema } from "../types/system.js";
import {
  errorToolResult,
  jsonToolResult,
  registerManagedTool,
  type ToolRegistrationContext,
} from "./context.js";

/**
 * 注册 ssh_system_info 远程只读体检工具
 */
export function registerSystemTools(ctx: ToolRegistrationContext): void {
  registerManagedTool(ctx, {
    name: "ssh_system_info",
    description:
      "一键无损采集远程 Linux 系统的发行版、内核、硬件架构、CPU 负载、内存/磁盘余量与监听端口摘要",
    inputSchema: SSHSystemInfoParamsSchema.shape,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    handler: async (params) => {
      try {
        return jsonToolResult(await ctx.systemService.getSystemInfo(params));
      } catch (error) {
        return errorToolResult("远程系统巡检失败", error);
      }
    },
  });
}
