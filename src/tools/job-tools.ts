/**
 * 远程受管脱机后台作业工具注册模块
 *
 * @author Ateng
 * @since 2026-12-23
 */

import {
  SSHJobCleanParamsSchema,
  SSHJobKillParamsSchema,
  SSHJobLogsParamsSchema,
  SSHJobStartParamsSchema,
  SSHJobStatusParamsSchema,
} from "../types/job.js";
import {
  errorToolResult,
  jsonToolResult,
  registerManagedTool,
  type ToolRegistrationContext,
} from "./context.js";

/**
 * 注册 ssh_job_* 后台脱机作业工具集
 */
export function registerJobTools(ctx: ToolRegistrationContext): void {
  // 1. 启动脱机后台作业
  registerManagedTool(ctx, {
    name: "ssh_job_start",
    description:
      "在远程主机后台脱机启动长耗时命令（编译/镜像构建/备份等），不受网络断开或 MCP 请求超时影响",
    inputSchema: SSHJobStartParamsSchema.shape,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    handler: async (params) => {
      try {
        const result = await ctx.jobService.startJob(params);
        return jsonToolResult({
          status: "started",
          jobId: result.jobId,
          pid: result.pid,
          jobDir: result.jobDir,
          message: `后台脱机作业已成功启动 (PID ${result.pid})，可通过 ssh_job_status 轮询或 ssh_job_logs 查看输出`,
        });
      } catch (error) {
        return errorToolResult("启动脱机后台作业失败", error);
      }
    },
  });

  // 2. 查询脱机后台作业状态
  registerManagedTool(ctx, {
    name: "ssh_job_status",
    description: "查询远程脱机后台作业的存活状态、退出码与执行信息",
    inputSchema: SSHJobStatusParamsSchema.shape,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    handler: async (params) => {
      try {
        return jsonToolResult(await ctx.jobService.getJobStatus(params));
      } catch (error) {
        return errorToolResult("查询作业状态失败", error);
      }
    },
  });

  // 3. 分段读取脱机后台作业日志
  registerManagedTool(ctx, {
    name: "ssh_job_logs",
    description: "分段或增量获取远程脱机后台作业的标准输出与错误日志",
    inputSchema: SSHJobLogsParamsSchema.shape,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    handler: async (params) => {
      try {
        return jsonToolResult(await ctx.jobService.getJobLogs(params));
      } catch (error) {
        return errorToolResult("读取作业日志失败", error);
      }
    },
  });

  // 4. 终止脱机后台作业
  registerManagedTool(ctx, {
    name: "ssh_job_kill",
    description: "向远程脱机后台作业进程发送终止信号（如 SIGTERM 或 SIGKILL）",
    inputSchema: SSHJobKillParamsSchema.shape,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    handler: async (params) => {
      try {
        const result = await ctx.jobService.killJob(params);
        return jsonToolResult({
          status: result.killed ? "killed" : "failed",
          jobId: result.jobId,
          pid: result.pid,
          message: result.killed
            ? `已成功向作业进程 ${result.pid} 下发终止信号`
            : `向作业进程 ${result.pid} 下发终止信号失败或进程已退出`,
        });
      } catch (error) {
        return errorToolResult("终止后台作业失败", error);
      }
    },
  });

  // 5. 清理脱机作业工作空间
  registerManagedTool(ctx, {
    name: "ssh_job_clean",
    description: "清理远程主机上已结束或过期的后台作业工作空间目录 (~/.mcp_jobs/)",
    inputSchema: SSHJobCleanParamsSchema.shape,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    handler: async (params) => {
      try {
        const result = await ctx.jobService.cleanJobs(params);
        return jsonToolResult({
          status: "cleaned",
          cleanedCount: result.cleanedCount,
          message: `已成功清理 ${result.cleanedCount} 个脱机作业工作空间`,
        });
      } catch (error) {
        return errorToolResult("清理作业空间失败", error);
      }
    },
  });
}
