/**
 * MCP Server 核心装配入口与 Stdio 传输协调器
 *
 * @author Ateng
 * @since 2026-10-03
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import dotenv from "dotenv";
import { z } from "zod";
import { getPreConnectParams, parseEnv } from "./config/env.js";
import { SSHConfigParser } from "./connection/config-parser.js";
import { ConnectionPool } from "./connection/pool.js";
import {
  TARGET_MACRO_ALL_ACTIVE,
  TARGET_MACRO_ALL_CONFIGURED,
  TargetResolver,
} from "./connection/target-resolver.js";
import { SafetyGuard } from "./security/guard.js";
import { OutputTruncator } from "./security/truncator.js";
import { validateConnectionTarget } from "./security/target-guard.js";
import { BatchExecService } from "./services/batch-exec-service.js";
import { ExecService } from "./services/exec-service.js";
import { SessionService } from "./services/session-service.js";
import { SFTPService } from "./services/sftp-service.js";
import { JobService } from "./services/job-service.js";
import { SystemService } from "./services/system-service.js";
import { TunnelService } from "./services/tunnel-service.js";
import { getHelpText, parseCLIArgs, runDoctor, SERVICE_VERSION } from "./cli/index.js";
import { AuditService } from "./audit/index.js";

import {
  ConfigHostInfoSchema,
  ConnectionInfoSchema,
  SSHConnectParamsSchema,
  SSHDisconnectParamsSchema,
  SSHListTargetsResultSchema,
} from "./types/connection.js";
import {
  SSHBatchExecParamsSchema,
  SSHExecParamsSchema,
  SSHSessionCloseParamsSchema,
  SSHSessionSendParamsSchema,
  SSHSessionStartParamsSchema,
} from "./types/exec.js";
import {
  SSHJobCleanParamsSchema,
  SSHJobKillParamsSchema,
  SSHJobLogsParamsSchema,
  SSHJobStartParamsSchema,
  SSHJobStatusParamsSchema,
} from "./types/job.js";
import {
  SFTPDownloadDirParamsSchema,
  SFTPDownloadParamsSchema,
  SFTPListDirParamsSchema,
  SFTPMkdirParamsSchema,
  SFTPPatchFileParamsSchema,
  SFTPReadFileParamsSchema,
  SFTPRemoveParamsSchema,
  SFTPStatParamsSchema,
  SFTPUploadDirParamsSchema,
  SFTPUploadParamsSchema,
  SFTPWriteFileParamsSchema,
} from "./types/sftp.js";
import {
  SSHSystemInfoParamsSchema,
  SSHSystemInfoResultSchema,
} from "./types/system.js";
import {
  SSHForwardPortParamsSchema,
  SSHTunnelCloseParamsSchema,
  TunnelInfoSchema,
} from "./types/tunnel.js";

// 1. 初始化环境变量配置
dotenv.config();

import { startSSEServer, type RunningSSEServer, type SSEServerOptions } from "./server/sse-server.js";

export { getPreConnectParams, maskSensitiveConfig, parseEnv } from "./config/env.js";
export type { AppConfig, ProxyJumpConfig, TargetHostConfig, TransportMode } from "./config/env.js";
export { startSSEServer };
export type { RunningSSEServer, SSEServerOptions };
export {
  ConnectionCircuitBreaker,
  ConnectionPool,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_COOLDOWN_MS,
  HostInCooldownError,
} from "./connection/pool.js";
export type {
  CircuitBreakerFailureRecord,
  ConnectionCircuitBreakerOptions,
} from "./connection/pool.js";
export { SSHConfigParser } from "./connection/config-parser.js";
export {
  TARGET_MACRO_ALL_ACTIVE,
  TARGET_MACRO_ALL_CONFIGURED,
  TargetResolver,
} from "./connection/target-resolver.js";
export type { TargetResolverOptions } from "./connection/target-resolver.js";
export { SystemService } from "./services/system-service.js";
export { TunnelService } from "./services/tunnel-service.js";
export { JobService } from "./services/job-service.js";
export {
  BATCH_NODE_HEAD_BYTES,
  BATCH_NODE_MAX_BYTES,
  BATCH_NODE_TAIL_BYTES,
  BatchExecService,
} from "./services/batch-exec-service.js";
export type { BatchExecServiceOptions } from "./services/batch-exec-service.js";
export { parseCLIArgs, getHelpText, SERVICE_VERSION, runDoctor } from "./cli/index.js";
export type { CLIOptions, DoctorCheckItem, DoctorResult, DoctorStatus } from "./cli/index.js";
export { AuditService } from "./audit/index.js";
export * from "./audit/types.js";
export { isTargetAllowed, validateConnectionTarget } from "./security/target-guard.js";

/**
 * MCP Server 初始化装配选项
 */
export interface MCPServerOptions {
  connectionPool?: ConnectionPool;
  configParser?: SSHConfigParser;
  safetyGuard?: SafetyGuard;
  outputTruncator?: OutputTruncator;
  execService?: ExecService;
  batchExecService?: BatchExecService;
  sessionService?: SessionService;
  sftpService?: SFTPService;
  tunnelService?: TunnelService;
  systemService?: SystemService;
  jobService?: JobService;
  auditService?: AuditService;
  allowDangerousCommands?: boolean;
  /** 自定义服务唯一名称标识 (ADR-0015，用于多实例区分及工具描述修饰) */
  serverName?: string;
  /** 注入大模型的系统级服务引导提示指示说明 (ADR-0015，握手即读) */
  serverInstructions?: string;
  /** 允许的目标主机白名单列表 (ADR-0017) */
  allowedTargets?: string[];
  /** 是否禁用动态建连工具调用 (ADR-0017) */
  disableDynamicConnect?: boolean;
}




/**
 * 创建并配置 MCP Server 实例与工具注册
 *
 * @param options 可选注入的底层服务与依赖实例
 * @return 配置完成的 McpServer 实例
 */
export function createMCPServer(options?: MCPServerOptions): McpServer {
  const envConfig = parseEnv();
  const configParser = options?.configParser ?? new SSHConfigParser();
  const pool =
    options?.connectionPool ??
    new ConnectionPool({
      configParser,
      connectTimeoutMs: envConfig.connectTimeoutMs,
    });
  const targetResolver = new TargetResolver({
    connectionPool: pool,
    configParser,
  });
  const safetyGuard = options?.safetyGuard ?? new SafetyGuard();
  const outputTruncator = options?.outputTruncator ?? new OutputTruncator();
  const auditService =
    options?.auditService ??
    new AuditService(envConfig.audit);
  const execService =
    options?.execService ??
    new ExecService({
      connectionPool: pool,
      safetyGuard,
      outputTruncator,
      allowDangerousCommands: options?.allowDangerousCommands,
      auditService,
    });
  const batchExecService =
    options?.batchExecService ??
    new BatchExecService({
      connectionPool: pool,
      configParser,
      targetResolver,
      safetyGuard,
      allowDangerousCommands: options?.allowDangerousCommands,
      auditService,
    });

  const sessionService =
    options?.sessionService ??
    new SessionService({
      connectionPool: pool,
      safetyGuard,
      outputTruncator,
    });
  const sftpService =
    options?.sftpService ??
    new SFTPService({
      connectionPool: pool,
    });
  const tunnelService =
    options?.tunnelService ??
    new TunnelService({
      connectionPool: pool,
    });
  const systemService =
    options?.systemService ??
    new SystemService({
      connectionPool: pool,
      execService,
    });
  const jobService =
    options?.jobService ??
    new JobService({
      execService,
    });

  const serverName = options?.serverName ?? envConfig.serverName;
  const serverInstructions = options?.serverInstructions ?? envConfig.serverInstructions;
  const allowedTargets = options?.allowedTargets ?? envConfig.allowedTargets;
  const disableDynamicConnect = options?.disableDynamicConnect ?? envConfig.disableDynamicConnect;

  const server = new McpServer(
    {
      name: serverName,
      version: SERVICE_VERSION,
    },
    serverInstructions ? { instructions: serverInstructions } : undefined
  );

  const shouldDecorate = Boolean(serverName && serverName !== "mcp-server-ssh");
  const decorateDesc = (desc: unknown): unknown =>
    typeof desc === "string" && shouldDecorate ? `[${serverName}] ${desc}` : desc;

  // 透明装配全生命周期安全审计切面 (ADR-0014) 与工具描述修饰 (ADR-0015)
  const originalRegisterTool = server.tool.bind(server);
  (server as any).tool = (name: string, ...args: any[]) => {
    if (args.length === 2 && typeof args[1] === "function") {
      const [desc, handler] = args;
      return (originalRegisterTool as any)(name, decorateDesc(desc), async () => {
        return auditService.recordToolCall(name, {}, async () => handler());
      });
    }
    if (args.length >= 2 && typeof args[args.length - 1] === "function") {
      const [desc, schema, handler] = [args[0], args[1], args[args.length - 1]];
      return (originalRegisterTool as any)(name, decorateDesc(desc), schema, async (params: any) => {
        return auditService.recordToolCall(name, params as Record<string, unknown>, async () => {
          return handler(params);
        });
      });
    }
    return (originalRegisterTool as any)(name, ...args);
  };



  // 1. 注册基础心跳与连通性检测工具
  server.tool(
    "ssh_ping",
    "测试 SSH MCP 服务的存活状态、版本信息与通信延迟",
    {
      message: z.string().optional().describe("回显自定义消息内容"),
    },
    async ({ message }) => {
      const payload = {
        status: "ok",
        service: "mcp-server-ssh",
        version: SERVICE_VERSION,
        echo: message ?? "pong",
        timestamp: new Date().toISOString(),
      };

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(payload, null, 2),
          },
        ],
      };
    }
  );

  // 2. 注册建立/载入 SSH 连接工具
  server.tool(
    "ssh_connect",
    "建立新的 SSH 主机连接，或依据本地 ~/.ssh/config 别名载入配置",
    SSHConnectParamsSchema.shape,
    async (params) => {
      try {
        // 目标白名单与禁用动态建连守卫校验 (ADR-0017)
        let targetHost = params.host;
        let targetPort = params.port ?? 22;
        let isConfigAlias = false;
        let jumpHost = params.proxyJump;

        if (params.sshConfigAlias) {
          const aliasConfig = configParser.resolveHost(params.sshConfigAlias);
          if (aliasConfig) {
            isConfigAlias = true;
            if (aliasConfig.host) {
              targetHost = aliasConfig.host;
            }
            if (aliasConfig.port) {
              targetPort = aliasConfig.port;
            }
            if (!jumpHost && aliasConfig.proxyJump) {
              jumpHost = aliasConfig.proxyJump;
            }
          }
        }

        validateConnectionTarget(
          targetHost || "",
          targetPort,
          jumpHost,
          {
            allowedTargets,
            disableDynamicConnect,
            isConfigAlias,
          }
        );

        const info = await pool.connect(params);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  status: "connected",
                  message: `成功连接至主机 ${info.host}:${info.port} (${info.username})`,
                  connection: info,
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `SSH 连接建立失败: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // 3. 注册断开 SSH 连接工具
  server.tool(
    "ssh_disconnect",
    "断开并关闭指定的 SSH 物理网络连接",
    SSHDisconnectParamsSchema.shape,
    async ({ connectionId }) => {
      const success = await pool.disconnect(connectionId);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                status: success ? "disconnected" : "not_found",
                connectionId,
                message: success ? `已成功断开连接 ${connectionId}` : `未找到指定标识的连接 ${connectionId}`,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // 4. 注册统一目标发现工具 (推荐)
  server.tool(
    "ssh_list_targets",
    "统一目标发现视图：一次性聚合返回当前已连接活跃节点与本地 ~/.ssh/config 预设主机清单",
    {},
    async () => {
      const discoveryResult = targetResolver.discoverTargets();
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(discoveryResult, null, 2),
          },
        ],
      };
    }
  );

  // 5. 注册列出活跃连接工具 (向后兼容，建议优先使用 ssh_list_targets)
  server.tool(
    "ssh_list_connections",
    "[Deprecated] 列出当前所有已建立且存活的 SSH 连接与默认路由状态（建议使用更全面的 ssh_list_targets）",
    {},
    async () => {
      const connections = pool.listConnections();
      const lastError = pool.getLastConnectionError();
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                total: connections.length,
                connections,
                ...(lastError ? { lastError } : {}),
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // 6. 注册列出本机预设主机别名工具 (向后兼容，建议优先使用 ssh_list_targets)
  server.tool(
    "ssh_list_config_hosts",
    "[Deprecated] 读取并列出本地 ~/.ssh/config 中解析到的所有 Host 别名与基本配置（建议使用更全面的 ssh_list_targets）",
    {},
    async () => {
      const hosts = configParser.listHosts();
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                total: hosts.length,
                hosts,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // 6. 注册无状态命令执行工具 (主力工具)
  server.tool(
    "ssh_exec",
    "在远程 Linux 主机执行单次无状态 Bash/Shell 命令，精准返回退出码、标准输出与标准错误",
    SSHExecParamsSchema.shape,
    async (params) => {
      try {
        const result = await execService.execute(params);
        return {
          isError: result.exitCode !== 0,
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `命令执行异常: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // 6b. 注册多主机批量无状态命令执行工具
  server.tool(
    "ssh_batch_exec",
    "向多台目标 Linux 主机批量分发执行无状态 Bash/Shell 命令（支持 @all_active、@all_configured、通配符、并发限流、串行中断及 16KB 紧凑输出截断）",
    SSHBatchExecParamsSchema.shape,
    async (params) => {
      try {
        const result = await batchExecService.executeBatch(params);
        return {
          isError: result.failed > 0 && result.succeeded === 0,
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `批量命令执行异常: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // 7. 注册启动交互式 PTY 伪终端会话工具
  server.tool(
    "ssh_session_start",
    "在远程主机启动持久交互式伪终端 (PTY) 会话，支持跨多次输入维持环境状态",
    SSHSessionStartParamsSchema.shape,
    async (params) => {
      try {
        const result = await sessionService.startSession(params);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  status: "started",
                  sessionId: result.sessionId,
                  message: "已成功启动持久交互式 PTY 伪终端会话",
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `PTY 终端启动失败: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // 8. 注册向持久终端发送输入/控制信号工具
  server.tool(
    "ssh_session_send",
    "向指定的持久 PTY 终端写入指令或控制信号（如 '\\x03' 发送 Ctrl+C），并收集增量屏幕回显",
    SSHSessionSendParamsSchema.shape,
    async (params) => {
      try {
        const result = await sessionService.sendInput(params);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `PTY 终端输入交互失败: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // 9. 注册关闭持久终端会话工具
  server.tool(
    "ssh_session_close",
    "关闭指定的持久交互式 PTY 终端会话并回收系统资源",
    SSHSessionCloseParamsSchema.shape,
    async (params) => {
      try {
        const result = await sessionService.closeSession(params);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  status: result.closed ? "closed" : "not_found",
                  sessionId: result.sessionId,
                  closed: result.closed,
                  message: result.closed ? "已成功关闭 PTY 终端会话" : "未找到对应的 PTY 终端会话",
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `PTY 终端关闭异常: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // 10. 注册读取远程文本文件工具
  server.tool(
    "sftp_read_file",
    "读取远程主机文本文件内容（单次读取限制 512KB 防爆，超出建议下载）",
    SFTPReadFileParamsSchema.shape,
    async (params) => {
      try {
        const result = await sftpService.readFile(params);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `读取远程文件失败: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // 11. 注册写入远程文本文件工具
  server.tool(
    "sftp_write_file",
    "写入并覆盖远程主机文本文件（支持自动递归创建父级目录）",
    SFTPWriteFileParamsSchema.shape,
    async (params) => {
      try {
        const result = await sftpService.writeFile(params);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `写入远程文件失败: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // 12. 注册浏览远程目录工具
  server.tool(
    "sftp_list_dir",
    "列出远程目录下的文件与子目录元数据列表",
    SFTPListDirParamsSchema.shape,
    async (params) => {
      try {
        const result = await sftpService.listDir(params);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `浏览远程目录失败: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // 13. 注册获取远程文件/目录状态工具
  server.tool(
    "sftp_stat",
    "获取远程文件或目录的 POSIX 详细元数据信息",
    SFTPStatParamsSchema.shape,
    async (params) => {
      try {
        const result = await sftpService.stat(params);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `获取文件元数据失败: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // 14. 注册创建远程目录工具
  server.tool(
    "sftp_mkdir",
    "在远程主机上创建目录（默认类似 mkdir -p 递归创建上级目录）",
    SFTPMkdirParamsSchema.shape,
    async (params) => {
      try {
        const result = await sftpService.mkdir(params);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `创建远程目录失败: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // 15. 注册删除远程文件或目录工具
  server.tool(
    "sftp_remove",
    "删除远程文件或目录（支持非空目录递归级联删除，内置防环保护）",
    SFTPRemoveParamsSchema.shape,
    async (params) => {
      try {
        const result = await sftpService.remove(params);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `删除远程路径失败: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // 16. 注册上传本地文件工具
  server.tool(
    "sftp_upload",
    "将宿主机本地文件快速上传至远程目标主机",
    SFTPUploadParamsSchema.shape,
    async (params) => {
      try {
        const result = await sftpService.upload(params);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `上传文件失败: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // 17. 注册下载远程文件工具
  server.tool(
    "sftp_download",
    "将远程主机上的文件快速下载到宿主机本地指定路径",
    SFTPDownloadParamsSchema.shape,
    async (params) => {
      try {
        const result = await sftpService.download(params);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `下载文件失败: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // 18. 注册远程文本文件差异补丁工具
  server.tool(
    "sftp_patch_file",
    "对远程大文本文件实施精准锚点文本块原子化替换，杜绝整文件覆写与行号漂移风险",
    SFTPPatchFileParamsSchema.shape,
    async (params) => {
      try {
        const result = await sftpService.patchFile(params);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `执行文件差异补丁失败: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // 19. 注册远程目录批量流式上传工具
  server.tool(
    "sftp_upload_dir",
    "基于纯 JS 内存流式 Tar 架构将宿主机本地整个目录树批量打包上传至远程主机并解压",
    SFTPUploadDirParamsSchema.shape,
    async (params, extra) => {
      try {
        const progressToken = extra?._meta?.progressToken;
        const result = await sftpService.uploadDir(params, {
          onProgress:
            progressToken !== undefined
              ? ({ progress, message }) => {
                  void extra
                    .sendNotification({
                      method: "notifications/progress",
                      params: {
                        progressToken,
                        progress,
                        ...(message ? { message } : {}),
                      },
                    })
                    .catch(() => {
                      // 客户端不支持或已断开进度通知时静默忽略
                    });
                }
              : undefined,
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `流式上传目录失败: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // 20. 注册远程目录批量流式下载工具
  server.tool(
    "sftp_download_dir",
    "基于纯 JS 流式 Tar 架构将远程目录打包并流式下载解压至宿主机本地",
    SFTPDownloadDirParamsSchema.shape,
    async (params) => {
      try {
        const result = await sftpService.downloadDir(params);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `流式下载目录失败: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // 21. 注册远程系统体检与环境巡检工具
  server.tool(
    "ssh_system_info",
    "一键无损采集远程 Linux 系统的发行版、内核、硬件架构、CPU 负载、内存/磁盘余量与监听端口摘要",
    SSHSystemInfoParamsSchema.shape,
    async (params) => {
      try {
        const result = await systemService.getSystemInfo(params);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `远程系统巡检失败: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // 22. 注册建立本地端口转发隧道工具
  server.tool(
    "ssh_forward_port",
    "建立本地端口转发隧道（-L），将宿主机本地端口经由 SSH 链路转发至远程内网服务（内置空闲超时释放防泄漏）",
    SSHForwardPortParamsSchema.shape,
    async (params) => {
      try {
        const result = await tunnelService.openTunnel(params);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  status: "listening",
                  message: `端口转发隧道已成功启动，正在监听本地 ${result.localHost}:${result.localPort} -> 远程 ${result.remoteHost}:${result.remotePort}`,
                  tunnel: result,
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `建立端口转发隧道失败: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // 23. 注册列出活跃端口转发隧道工具
  server.tool(
    "ssh_tunnel_list",
    "列出当前所有活跃的端口转发隧道状态、端口映射与传输统计",
    {},
    async () => {
      const tunnels = tunnelService.listTunnels();
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                total: tunnels.length,
                tunnels,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // 24. 注册关闭端口转发隧道工具
  server.tool(
    "ssh_tunnel_close",
    "按标识符主动关闭指定的端口转发隧道并释放宿主机本地监听端口",
    SSHTunnelCloseParamsSchema.shape,
    async (params) => {
      const result = await tunnelService.closeTunnel(params);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                status: result.closed ? "closed" : "not_found",
                tunnelId: result.tunnelId,
                message: result.closed ? `已成功关闭端口转发隧道 ${result.tunnelId}` : `未找到指定标识符的隧道 ${result.tunnelId}`,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // 25. 注册启动脱机后台作业工具
  server.tool(
    "ssh_job_start",
    "在远程主机后台脱机启动长耗时命令（编译/镜像构建/备份等），不受网络断开或 MCP 请求超时影响",
    SSHJobStartParamsSchema.shape,
    async (params) => {
      try {
        const result = await jobService.startJob(params);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  status: "started",
                  jobId: result.jobId,
                  pid: result.pid,
                  jobDir: result.jobDir,
                  message: `后台脱机作业已成功启动 (PID ${result.pid})，可通过 ssh_job_status 轮询或 ssh_job_logs 查看输出`,
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `启动脱机后台作业失败: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // 26. 注册查询脱机后台作业状态工具
  server.tool(
    "ssh_job_status",
    "查询远程脱机后台作业的存活状态、退出码与执行信息",
    SSHJobStatusParamsSchema.shape,
    async (params) => {
      try {
        const result = await jobService.getJobStatus(params);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `查询作业状态失败: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // 27. 注册分段读取脱机后台作业日志工具
  server.tool(
    "ssh_job_logs",
    "分段或增量获取远程脱机后台作业的标准输出与错误日志",
    SSHJobLogsParamsSchema.shape,
    async (params) => {
      try {
        const result = await jobService.getJobLogs(params);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `读取作业日志失败: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // 28. 注册终止脱机后台作业工具
  server.tool(
    "ssh_job_kill",
    "向远程脱机后台作业进程发送终止信号（如 SIGTERM 或 SIGKILL）",
    SSHJobKillParamsSchema.shape,
    async (params) => {
      try {
        const result = await jobService.killJob(params);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  status: result.killed ? "killed" : "failed",
                  jobId: result.jobId,
                  pid: result.pid,
                  message: result.killed ? `已成功向作业进程 ${result.pid} 下发终止信号` : `向作业进程 ${result.pid} 下发终止信号失败或进程已退出`,
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `终止后台作业失败: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // 29. 注册清理脱机作业工作空间工具
  server.tool(
    "ssh_job_clean",
    "清理远程主机上已结束或过期的后台作业工作空间目录 (~/.mcp_jobs/)",
    SSHJobCleanParamsSchema.shape,
    async (params) => {
      try {
        const result = await jobService.cleanJobs(params);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  status: "cleaned",
                  cleanedCount: result.cleanedCount,
                  message: `已成功清理 ${result.cleanedCount} 个脱机作业工作空间`,
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `清理作业空间失败: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  return server;
}

/**
 * 依据应用配置并发异步预连接 MCP_SSH_PRECONNECT_TARGETS 指定的多台主机
 *
 * 采用软容错 (Fail-Soft) 机制，单机失联仅记录 warning 并进入熔断器冷却期，不阻断服务正常启动
 *
 * @param pool 连接池实例
 * @param config 应用全局配置
 */
export async function preconnectConfiguredHosts(
  pool: ConnectionPool,
  config: ReturnType<typeof parseEnv>
): Promise<void> {
  const targets = config.preconnectTargets;
  if (!targets || targets.length === 0) {
    return;
  }

  process.stderr.write(
    `[mcp-server-ssh] 检测到多主机预连清单 (${targets.length} 个目标: ${targets.join(", ")})，正在并发发起预建连...\n`
  );

  await Promise.allSettled(
    targets.map(async (alias) => {
      try {
        const info = await pool.connect({
          sshConfigAlias: alias,
          connectionId: alias,
          setAsDefault: false,
          readyTimeout: config.connectTimeoutMs,
          keepaliveInterval: config.keepAliveIntervalMs,
          username: config.target?.username,
          password: config.target?.password,
          privateKey: config.target?.privateKey,
          passphrase: config.target?.passphrase,
        });
        process.stderr.write(
          `[mcp-server-ssh] 预连主机成功: [${info.connectionId}] -> ${info.host}:${info.port}\n`
        );
      } catch (err) {
        process.stderr.write(
          `[mcp-server-ssh] [WARN] 预连主机 "${alias}" 失败 (已实施软容错与熔断保护): ${
            err instanceof Error ? err.message : String(err)
          }\n`
        );
      }
    })
  );

  // 若此前尚未设置默认连接，将首个预连成功的活跃连接设为默认连接
  if (!pool.getConnection()) {
    const active = pool.listConnections();
    if (active.length > 0) {
      pool.setDefaultConnection(active[0].connectionId);
    }
  }
}

/**
 * 依据应用配置自动预建立默认主机连接与多主机预连清单
 */
async function autoConnectDefaultHost(pool: ConnectionPool, config: ReturnType<typeof parseEnv>): Promise<void> {
  const preConnectParams = getPreConnectParams(config);

  if (preConnectParams) {
    const targetLabel = preConnectParams.sshConfigAlias || preConnectParams.host || "default";
    try {
      process.stderr.write(`[mcp-server-ssh] 检测到默认主机配置，正在尝试自动建连 (${targetLabel})...\n`);
      const info = await pool.connect(preConnectParams);
      process.stderr.write(`[mcp-server-ssh] 默认主机自动建连成功: ${info.connectionId} -> ${info.host}\n`);
    } catch (err) {
      process.stderr.write(
        `[mcp-server-ssh] 默认主机自动建连失败: ${err instanceof Error ? err.message : String(err)}\n`
      );
    }
  }

  await preconnectConfiguredHosts(pool, config);
}

/**
 * 依据应用配置自动预建立端口转发或 SOCKS5 代理隧道 (12-Factor App)
 */
async function autoOpenDefaultTunnel(tunnelService: TunnelService, config: ReturnType<typeof parseEnv>): Promise<void> {
  if (!config.tunnel) {
    return;
  }

  const t = config.tunnel;
  try {
    process.stderr.write(
      `[mcp-server-ssh] 检测到预建隧道配置，正在启动 ${t.type} 隧道 (${t.localHost}:${t.localPort} -> ${t.remoteHost}:${t.remotePort ?? "*"})...\n`
    );
    const info = await tunnelService.openTunnel({
      type: t.type,
      localHost: t.localHost,
      localPort: t.localPort,
      remoteHost: t.remoteHost,
      remotePort: t.remotePort,
      idleTimeoutSeconds: t.idleTimeoutSeconds,
    });
    process.stderr.write(
      `[mcp-server-ssh] 预建端口转发隧道已就绪: [${info.tunnelId}] ${info.type} 模式监听本地 ${info.localHost}:${info.localPort}\n`
    );
  } catch (err) {
    process.stderr.write(
      `[mcp-server-ssh] 预建端口转发隧道启动失败: ${err instanceof Error ? err.message : String(err)}\n`
    );
  }
}

/**
 * 启动 MCP 服务通信传输并监听请求 (支持 stdio 与 sse 双模)
 *
 * @param customPool 可选注入的底层连接池实例
 * @param customConfig 可选注入的应用全局配置
 * @param customCliOptions 可选注入的 CLI 命令行解析选项 (ADR-0015)
 * @return 优雅停机控制器函数
 */
export async function startServer(
  customPool?: ConnectionPool,
  customConfig?: ReturnType<typeof parseEnv>,
  customCliOptions?: ReturnType<typeof parseCLIArgs>
): Promise<() => Promise<void>> {
  const config = customConfig ?? parseEnv();
  const serverName = customCliOptions?.serverName ?? config.serverName;
  const serverInstructions = customCliOptions?.serverInstructions ?? config.serverInstructions;

  const configParser = new SSHConfigParser();
  const pool =
    customPool ??
    new ConnectionPool({
      configParser,
      connectTimeoutMs: config.connectTimeoutMs,
    });
  const tunnelService = new TunnelService({ connectionPool: pool });
  const auditService = new AuditService(config.audit);
  const server = createMCPServer({
    connectionPool: pool,
    configParser,
    tunnelService,
    auditService,
    allowDangerousCommands: config.allowDangerousCommands,
    serverName,
    serverInstructions,
    allowedTargets: config.allowedTargets,
    disableDynamicConnect: config.disableDynamicConnect,
  });

  // 1. 依据环境变量自动预建立默认主机连接
  await autoConnectDefaultHost(pool, config);

  // 2. 依据环境变量自动预建立端口转发隧道 (12-Factor App)
  await autoOpenDefaultTunnel(tunnelService, config);

  let sseInstance: RunningSSEServer | undefined;
  let isShuttingDown = false;

  const shutdown = async () => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    process.stderr.write("[mcp-server-ssh] 正在优雅关闭所有连接与服务...\n");
    if (sseInstance) {
      await sseInstance.close();
    }
    await auditService.close();
    await tunnelService.closeAll();
    await pool.closeAll();
    await server.close();
  };

  const onSignal = async () => {
    await shutdown();
    process.exit(0);
  };

  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  // 3. 根据传输模式路由分发
  if (config.transport === "sse") {
    process.stderr.write(
      `[mcp-server-ssh] 服务正在通过 SSE HTTP 模式启动 (${config.serverHost}:${config.serverPort})...\n`
    );
    sseInstance = await startSSEServer({
      serverFactory: () =>
        createMCPServer({
          connectionPool: pool,
          configParser,
          tunnelService,
          auditService,
          serverName,
          serverInstructions,
          allowedTargets: config.allowedTargets,
          disableDynamicConnect: config.disableDynamicConnect,
        }),
      host: config.serverHost,
      port: config.serverPort,
      serviceVersion: SERVICE_VERSION,
      authToken: config.authToken,
      allowedOrigins: config.allowedOrigins,
    });

    process.stderr.write(
      `[mcp-server-ssh] SSE HTTP 服务已就绪: http://${config.serverHost}:${sseInstance.port}/sse\n`
    );
  } else {
    const transport = new StdioServerTransport();
    process.stderr.write("[mcp-server-ssh] 服务正在通过 stdio 启动...\n");
    await server.connect(transport);
    process.stderr.write("[mcp-server-ssh] 服务已就绪，正在监听 JSON-RPC 消息\n");
  }

  return shutdown;
}

/**
 * CLI 命令行入口调度器
 *
 * 拦截 --help, --version, --doctor 等长短标志并执行对应动作；未传标志时无缝启动 MCP 服务
 *
 * @param argv 命令行参数切片，默认使用 process.argv.slice(2)
 */
export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const cliArgs = parseCLIArgs(argv);

  if (cliArgs.help) {
    process.stdout.write(getHelpText() + "\n");
    process.exit(0);
  }

  if (cliArgs.version) {
    process.stdout.write(`v${SERVICE_VERSION}\n`);
    process.exit(0);
  }

  if (cliArgs.doctor) {
    const result = await runDoctor();
    process.stdout.write(result.output + "\n");
    process.exit(result.success ? 0 : 1);
  }

  // 正常启动 MCP 服务端 (stdio 或 sse)
  await startServer(undefined, undefined, cliArgs);
}


// 非测试环境下自动启动服务
if (!process.env.VITEST && process.env.NODE_ENV !== "test") {
  main().catch((error) => {
    process.stderr.write(`[mcp-server-ssh] 启动异常退出: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
