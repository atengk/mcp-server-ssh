/**
 * 远程无状态命令执行、集群批量调度与持久 PTY 终端会话工具注册模块
 *
 * @author Ateng
 * @since 2026-12-23
 */

import {
  SSHBatchExecParamsSchema,
  SSHExecParamsSchema,
  SSHSessionCloseParamsSchema,
  SSHSessionSendParamsSchema,
  SSHSessionStartParamsSchema,
} from "../types/exec.js";
import {
  createProgressForwarder,
  errorToolResult,
  jsonToolResult,
  registerManagedTool,
  type ToolRegistrationContext,
} from "./context.js";

/**
 * 注册 ssh_exec、ssh_batch_exec 及 ssh_session_* 工具集
 */
export function registerExecTools(ctx: ToolRegistrationContext): void {
  // 1. 无状态单命令执行
  registerManagedTool(ctx, {
    name: "ssh_exec",
    description: "在远程 Linux 主机执行单次无状态 Bash/Shell 命令，精准返回退出码、标准输出与标准错误",
    inputSchema: SSHExecParamsSchema.shape,
    annotations: {
      readOnlyHint: ctx.securityMode === "readonly",
      destructiveHint: ctx.securityMode !== "readonly",
      idempotentHint: false,
      openWorldHint: true,
    },
    handler: async (params, extra) => {
      try {
        const result = await ctx.execService.execute(params, {
          signal: extra?.signal,
        });
        return jsonToolResult(result, result.exitCode !== 0);
      } catch (error) {
        return errorToolResult("命令执行异常", error);
      }
    },
  });

  // 2. 多主机批量无状态命令执行（支持节点级进度通知与取消信号）
  registerManagedTool(ctx, {
    name: "ssh_batch_exec",
    description:
      "向多台目标 Linux 主机批量分发执行无状态 Bash/Shell 命令（支持 @all_active、@all_configured、通配符、并发限流、串行中断及 16KB 紧凑输出截断）",
    inputSchema: SSHBatchExecParamsSchema.shape,
    annotations: {
      readOnlyHint: ctx.securityMode === "readonly",
      destructiveHint: ctx.securityMode !== "readonly",
      idempotentHint: false,
      openWorldHint: true,
    },
    handler: async (params, extra) => {
      try {
        const result = await ctx.batchExecService.executeBatch(params, {
          signal: extra?.signal,
          onProgress: createProgressForwarder(extra),
        });
        return jsonToolResult(result, result.failed > 0 && result.succeeded === 0);
      } catch (error) {
        return errorToolResult("批量命令执行异常", error);
      }
    },
  });

  // 3. 启动交互式 PTY 伪终端会话
  registerManagedTool(ctx, {
    name: "ssh_session_start",
    description: "在远程主机启动持久交互式伪终端 (PTY) 会话，支持跨多次输入维持环境状态",
    inputSchema: SSHSessionStartParamsSchema.shape,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    handler: async (params) => {
      try {
        const result = await ctx.sessionService.startSession(params);
        return jsonToolResult({
          status: "started",
          sessionId: result.sessionId,
          message: "已成功启动持久交互式 PTY 伪终端会话",
        });
      } catch (error) {
        return errorToolResult("PTY 终端启动失败", error);
      }
    },
  });

  // 4. 向持久终端发送输入/控制信号
  registerManagedTool(ctx, {
    name: "ssh_session_send",
    description:
      "向指定的持久 PTY 终端写入指令或控制信号（如 '\\x03' 发送 Ctrl+C），并收集增量屏幕回显",
    inputSchema: SSHSessionSendParamsSchema.shape,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    handler: async (params) => {
      try {
        const result = await ctx.sessionService.sendInput(params);
        return jsonToolResult(result);
      } catch (error) {
        return errorToolResult("PTY 终端输入交互失败", error);
      }
    },
  });

  // 5. 关闭持久终端会话
  registerManagedTool(ctx, {
    name: "ssh_session_close",
    description: "关闭指定的持久交互式 PTY 终端会话并回收系统资源",
    inputSchema: SSHSessionCloseParamsSchema.shape,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: async (params) => {
      try {
        const result = await ctx.sessionService.closeSession(params);
        return jsonToolResult({
          status: result.closed ? "closed" : "not_found",
          sessionId: result.sessionId,
          closed: result.closed,
          message: result.closed
            ? "已成功关闭 PTY 终端会话"
            : "未找到对应的 PTY 终端会话",
        });
      } catch (error) {
        return errorToolResult("PTY 终端关闭异常", error);
      }
    },
  });
}
