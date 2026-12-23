/**
 * 远程无状态命令执行服务
 *
 * 集成恒定内存流式有界截断防 OOM (ADR-0020)、Login Shell POSIX 降级、
 * Shell 内联环境变量导出、NOPASSWD Sudo 支持及操作前透明重连。
 *
 * @author Ateng
 * @since 2026-10-03
 */

import type { ClientChannel, ExecOptions } from "ssh2";
import type { ConnectionPoolLike, ManagedConnection } from "../connection/pool.js";
import { SafetyGuard } from "../security/guard.js";
import { OutputTruncator } from "../security/truncator.js";
import type { AuditService } from "../audit/index.js";
import {
  SSHExecParamsSchema,
  type SSHExecInputParams,
  type SSHExecParams,
  type SSHExecResult,
} from "../types/exec.js";

/**
 * 合法 POSIX Shell 环境变量名正则（防范注入绕过）
 */
export const SHELL_ENV_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * 单引号转义 Shell 字符串
 */
function escapeSingleQuote(value: string): string {
  return value.replace(/'/g, "'\\''");
}

/**
 * 构造严格校验后的 Shell 内联环境变量导出前置语句
 */
export function buildInlineEnvExports(env?: Record<string, string>): string {
  if (!env) {
    return "";
  }
  const entries = Object.entries(env);
  if (entries.length === 0) {
    return "";
  }

  const exports: string[] = [];
  for (const [key, val] of entries) {
    if (!SHELL_ENV_KEY_REGEX.test(key)) {
      throw new Error(
        `[mcp-server-ssh] 参数校验失败: 非法的环境变量键名 "${key}"（仅允许字母、数字与下划线且不能以数字开头）`
      );
    }
    exports.push(`export ${key}='${escapeSingleQuote(String(val))}'`);
  }

  return exports.join("; ");
}

/**
 * 命令执行服务配置选项
 */
export interface ExecServiceOptions {
  connectionPool: ConnectionPoolLike;
  safetyGuard?: SafetyGuard;
  outputTruncator?: OutputTruncator;
  allowDangerousCommands?: boolean;
  auditService?: AuditService;
}

/**
 * 单次执行的运行时控制选项
 */
export interface ExecRuntimeOptions {
  /** 可选的请求取消信号（用于中断远程执行通道） */
  signal?: AbortSignal;
  /**
   * 仅限内部硬编码只读探针（如 JobService.getJobStatus / getJobLogs）使用：
   * 跳过 readonly 用户命令白名单拦截，不暴露于任何 MCP 工具入参。
   */
  bypassReadonlyCommandCheck?: boolean;
}

/**
 * 远程命令执行核心服务
 */
export class ExecService {
  private connectionPool: ConnectionPoolLike;
  private safetyGuard: SafetyGuard;
  private outputTruncator: OutputTruncator;
  private allowDangerousCommands: boolean;
  private auditService?: AuditService;

  public constructor(options: ExecServiceOptions) {
    this.connectionPool = options.connectionPool;
    this.safetyGuard = options.safetyGuard ?? new SafetyGuard();
    this.outputTruncator = options.outputTruncator ?? new OutputTruncator();
    this.allowDangerousCommands = options.allowDangerousCommands ?? false;
    this.auditService = options.auditService;
  }

  /**
   * 校验命令安全性并记录安全审计事件
   *
   * @param command 待执行的命令字符串
   * @param dangerouslySkipSafetyCheck 是否跳过安全守卫校验
   * @param connectionId 可选的目标连接标识
   * @throws 当触发高危规则或未授权跳过安全检查时抛出异常
   */
  public validateCommandSafety(
    command: string,
    dangerouslySkipSafetyCheck = false,
    connectionId?: string
  ): void {
    if (dangerouslySkipSafetyCheck) {
      if (this.safetyGuard.getSecurityMode() === "readonly") {
        throw new Error(
          "[MCP 安全守卫阻断] readonly 安全模式下严禁跳过安全规则校验 (dangerouslySkipSafetyCheck)"
        );
      }
      if (!this.allowDangerousCommands) {
        throw new Error(
          "拒绝执行危险命令：检测到 dangerouslySkipSafetyCheck 请求，但服务端未配置环境变量 MCP_SSH_ALLOW_DANGEROUS_COMMANDS=true 授权放行"
        );
      }
      void this.auditService?.log({
        level: "security",
        category: "safety",
        action: "dangerous_command_override",
        connectionId,
        params: { command },
        result: { status: "success", durationMs: 0 },
        source: "service_internal",
      });
      return;
    }

    const validation = this.safetyGuard.validate(command);
    if (!validation.isAllowed) {
      const errMessage = validation.reason || "命令触发高危安全拦截，拒绝执行";
      void this.auditService?.log({
        level: "security",
        category: "safety",
        action: "safety_guard_blocked",
        connectionId,
        params: { command },
        result: {
          status: "blocked",
          durationMs: 0,
          error: errMessage,
        },
        source: "service_internal",
      });
      throw new Error(errMessage);
    }
  }

  /**
   * 执行无状态远程 Shell 命令（支持恒定内存流式截断、POSIX sh 自动降级与操作前透明重连）
   *
   * @param rawParams 命令执行入参
   * @param runtimeOptions 可选的取消信号等运行时控制选项
   * @return 命令执行退出码、耗时与截断净化后的输出结果
   * @throws 触发高危拦截规则、连接缺失或超时中断时抛出异常
   */
  public async execute(
    rawParams: SSHExecInputParams,
    runtimeOptions?: ExecRuntimeOptions
  ): Promise<SSHExecResult> {
    const params: SSHExecParams = SSHExecParamsSchema.parse(rawParams);
    const startTime = Date.now();

    // 1. readonly 模式下直接阻断 sudo 提权 (ADR-0020)
    if (params.sudo && this.safetyGuard.getSecurityMode() === "readonly") {
      throw new Error("[MCP 安全守卫阻断] readonly 安全模式禁止使用 sudo 特权提权");
    }

    // 2. 前置安全守卫校验（支持环境变量集中配置 + 入参显式双重授权逃生门）
    if (!runtimeOptions?.bypassReadonlyCommandCheck) {
      this.validateCommandSafety(
        params.command,
        params.dangerouslySkipSafetyCheck,
        params.connectionId
      );
    }

    // 3. 提前校验环境变量键名合法性（防止 dryRun 放过非法键）
    const envExportPrefix = params.rawExec ? "" : buildInlineEnvExports(params.env);
    if (params.rawExec && params.env) {
      buildInlineEnvExports(params.env);
    }

    // 4. 若仅为试运行检测 (dryRun)，放行并直接返回测试标记
    if (params.dryRun) {
      return {
        exitCode: 0,
        stdout: `[dryRun] 命令已通过安全规则检测，未真正下发执行: ${params.command}`,
        stderr: "",
        executionTimeMs: Date.now() - startTime,
        isTruncated: false,
        totalBytes: 0,
      };
    }

    // 5. 获取目标或默认活跃物理连接（若意外断连则自动触发操作前透明重连）
    const conn = await this.connectionPool.ensureConnection(params.connectionId);
    if (!conn) {
      const lastErr = this.connectionPool.getLastConnectionError();
      const detail = lastErr ? `。最近一次尝试建连失败原因: ${lastErr}` : "";
      throw new Error(
        `未找到可用的 SSH 连接 (${params.connectionId || "默认连接"})${detail}，请先通过 ssh_connect 建立连接`
      );
    }

    const cachedShell = conn.detectedShell ?? "bash";
    const initialShellBin: "bash" | "sh" = cachedShell === "bash" ? "bash" : "sh";
    const initialUseLoginFlag = cachedShell !== "sh";

    // 6. 记录 sudo 提权安全审计事件
    const sudoPassword = params.sudo ? params.sudoPassword || conn.password : undefined;
    if (params.sudo) {
      void this.auditService?.log({
        level: "security",
        category: "exec",
        action: "escalate_sudo",
        connectionId: params.connectionId ?? conn.id,
        params: { command: params.command, mode: sudoPassword ? "stdin_password" : "nopasswd" },
        result: { status: "success", durationMs: 0 },
        source: "service_internal",
      });
    }

    // 7. 组装并执行命令；若首次在无 Bash 容器（Alpine/BusyBox）返回 127 bash not found，自动降级为 POSIX sh 并精准缓存是否支持 -l
    const execOptions: ExecOptions = {};
    if (params.rawExec && params.env) {
      execOptions.env = params.env;
    }

    const initialCommand = this.composeFinalCommand(
      params,
      initialShellBin,
      envExportPrefix,
      sudoPassword,
      initialUseLoginFlag
    );

    const firstResult = await this.runChannelExec(
      conn,
      initialCommand,
      execOptions,
      params.timeoutMs || 60000,
      sudoPassword,
      startTime,
      runtimeOptions?.signal
    );

    // 仅当远端根本不存在 bash 可执行文件（退出码 127 且 stderr 指示 bash 未找到）时安全降级为 sh
    // 由于 bash 本身未启动，用户命令 100% 未曾执行，安全无副作用 (ADR-0020)
    if (
      !params.rawExec &&
      cachedShell === "bash" &&
      firstResult.exitCode === 127 &&
      /\bbash\b.*(?:not found|No such file)/i.test(firstResult.stderr)
    ) {
      conn.detectedShell = "sh-login";
      const fallbackCommand = this.composeFinalCommand(
        params,
        "sh",
        envExportPrefix,
        sudoPassword,
        true
      );
      const shLoginResult = await this.runChannelExec(
        conn,
        fallbackCommand,
        execOptions,
        params.timeoutMs || 60000,
        sudoPassword,
        startTime,
        runtimeOptions?.signal
      );

      // 极少数极简 sh 不支持 -l 标志时再降级为标准 sh -c 并永久缓存 "sh"
      if (
        shLoginResult.exitCode !== 0 &&
        /illegal option|unknown option|invalid option/i.test(shLoginResult.stderr)
      ) {
        conn.detectedShell = "sh";
        const plainShCommand = this.composeFinalCommand(
          params,
          "sh",
          envExportPrefix,
          sudoPassword,
          false
        );
        return this.runChannelExec(
          conn,
          plainShCommand,
          execOptions,
          params.timeoutMs || 60000,
          sudoPassword,
          startTime,
          runtimeOptions?.signal
        );
      }

      return shLoginResult;
    }

    if (!params.rawExec && conn.detectedShell === undefined) {
      conn.detectedShell = cachedShell;
    }

    return firstResult;
  }

  /**
   * 依据是否启用 sudo / cwd / env / rawExec 与目标 Shell 类型组装最终远端命令行 (ADR-0011 / ADR-0020)
   */
  private composeFinalCommand(
    params: SSHExecParams,
    shellBin: "bash" | "sh",
    envExportPrefix: string,
    sudoPassword: string | undefined,
    useLoginFlag: boolean
  ): string {
    const shellFlag = useLoginFlag ? "-l -c" : "-c";

    // 内部命令体拼装：先导出内联 env，再切换 cwd，最后执行用户命令
    const innerParts: string[] = [];
    if (envExportPrefix) {
      innerParts.push(envExportPrefix);
    }
    if (params.cwd) {
      innerParts.push(`cd '${escapeSingleQuote(params.cwd)}'`);
    }
    innerParts.push(params.command);
    const innerPayload = innerParts.join(" && ");

    if (params.sudo) {
      const hasCompoundSyntax = /[;&|\n]/.test(params.command);
      const needsInnerShell =
        Boolean(params.cwd) || Boolean(envExportPrefix) || hasCompoundSyntax;

      const sudoPrefix = sudoPassword ? "sudo -S -p ''" : "sudo -n";

      if (params.rawExec && !needsInnerShell) {
        return `${sudoPrefix} ${params.command}`;
      }

      // 将 env、cwd 与复合命令统一置于 sudo 内部的特权命令包装器中执行，彻底根治 sudo cd 报错与 env_reset 清洗
      const sudoWrapped = `${sudoPrefix} -- ${shellBin} -c '${escapeSingleQuote(innerPayload)}'`;
      if (params.rawExec) {
        return sudoWrapped;
      }
      return `${shellBin} ${shellFlag} '${escapeSingleQuote(sudoWrapped)}'`;
    }

    if (params.rawExec) {
      if (params.cwd) {
        return `cd '${escapeSingleQuote(params.cwd)}' && ${params.command}`;
      }
      return params.command;
    }

    return `${shellBin} ${shellFlag} '${escapeSingleQuote(innerPayload)}'`;
  }

  /**
   * 在底层 SSH Channel 上执行单次命令并使用 O(maxBytes) 流式采集器收集输出
   */
  private runChannelExec(
    conn: ManagedConnection,
    finalCommand: string,
    execOptions: ExecOptions,
    timeoutMs: number,
    sudoPassword: string | undefined,
    startTime: number,
    abortSignal?: AbortSignal
  ): Promise<SSHExecResult> {
    return new Promise<SSHExecResult>((resolve, reject) => {
      if (abortSignal?.aborted) {
        return reject(new Error("远程命令执行已取消"));
      }

      let isSettled = false;
      let timer: NodeJS.Timeout | undefined;
      let activeStream: ClientChannel | undefined;

      const cleanupAbort = () => {
        if (abortSignal) {
          abortSignal.removeEventListener("abort", onAbort);
        }
      };

      const terminateStream = () => {
        if (!activeStream) return;
        try {
          if (typeof activeStream.signal === "function") {
            activeStream.signal("KILL");
          }
          activeStream.close();
        } catch {
          // 忽略通道关闭阶段异常
        }
      };

      const onAbort = () => {
        if (!isSettled) {
          isSettled = true;
          if (timer) clearTimeout(timer);
          cleanupAbort();
          terminateStream();
          reject(new Error("远程命令执行已被调用方取消"));
        }
      };

      if (abortSignal) {
        abortSignal.addEventListener("abort", onAbort, { once: true });
      }

      conn.client.exec(finalCommand, execOptions, (err, stream: ClientChannel) => {
        if (err) {
          if (!isSettled) {
            isSettled = true;
            cleanupAbort();
            reject(new Error(`远程命令通道创建失败: ${err.message}`));
          }
          return;
        }

        if (isSettled) {
          try {
            stream.close();
          } catch {}
          return;
        }

        activeStream = stream;

        // 若启用了带密码的 sudo 提权，通过 stdin 数据流安全注入密码（零命令行泄露）
        if (sudoPassword) {
          try {
            if (typeof stream.write === "function") {
              stream.write(`${sudoPassword}\n`);
            }
          } catch {}
        }

        // ADR-0020: 使用恒定内存 O(maxBytes) 流式双端采集器，从根源杜绝大输出 OOM
        const stdoutCollector = this.outputTruncator.createStreamCollector();
        const stderrCollector = this.outputTruncator.createStreamCollector();

        // 设置执行超时熔断计时器
        timer = setTimeout(() => {
          if (!isSettled) {
            isSettled = true;
            cleanupAbort();
            terminateStream();
            reject(
              new Error(
                `远程命令执行超时（设定限制为 ${timeoutMs}ms）。如需执行耗时较长的命令（如编译、打包、下载），请显式指定更长的 timeoutMs 参数，或使用 ssh_job_start 脱机后台作业 / ssh_session_* 交互终端会话模式。`
              )
            );
          }
        }, timeoutMs);

        stream.stdout.on("data", (chunk: Buffer | string) => {
          stdoutCollector.push(chunk);
        });

        stream.stderr.on("data", (chunk: Buffer | string) => {
          stderrCollector.push(chunk);
        });

        let exitCode: number | null = null;
        stream.on("exit", (code: number | null) => {
          exitCode = code;
        });

        stream.on("close", () => {
          if (!isSettled) {
            isSettled = true;
            if (timer) clearTimeout(timer);
            cleanupAbort();

            const processedStdout = stdoutCollector.finish();
            const processedStderr = stderrCollector.finish();

            resolve({
              exitCode: exitCode ?? 0,
              stdout: processedStdout.text,
              stderr: processedStderr.text,
              executionTimeMs: Date.now() - startTime,
              isTruncated: processedStdout.isTruncated || processedStderr.isTruncated,
              totalBytes: processedStdout.originalBytes + processedStderr.originalBytes,
            });
          }
        });

        stream.on("error", (streamErr: Error) => {
          if (!isSettled) {
            isSettled = true;
            if (timer) clearTimeout(timer);
            cleanupAbort();
            reject(new Error(`命令执行数据流异常: ${streamErr.message}`));
          }
        });
      });
    });
  }
}
