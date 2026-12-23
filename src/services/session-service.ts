/**
 * 远程持久 PTY 交互式终端会话服务
 *
 * 具备分片输入整行拼装安全检测（防范拆包绕过 Safety Guard）、256KB 有界环形输出缓冲、
 * 物理断连级联清理与空闲自动超时销毁机制 (ADR-0020)。
 *
 * @author Ateng
 * @since 2026-10-03
 */

import type { ClientChannel } from "ssh2";
import type { ConnectionPoolLike } from "../connection/pool.js";
import { SafetyGuard } from "../security/guard.js";
import { OutputTruncator } from "../security/truncator.js";
import type {
  SSHSessionCloseParams,
  SSHSessionSendParams,
  SSHSessionStartParams,
} from "../types/exec.js";

/**
 * 默认单个 PTY 会话内存输出缓冲上限：256KB
 */
export const DEFAULT_SESSION_MAX_BUFFER_BYTES = 262_144;

/**
 * 默认单个 PTY 会话空闲超时回收时间：30 分钟
 */
export const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * 活跃 PTY 终端会话内部数据结构
 */
interface ActivePTYSession {
  sessionId: string;
  connectionId: string;
  stream: ClientChannel;
  buffer: string[];
  bufferBytes: number;
  /** 跨多次 sendInput 累积当前尚未按回车提交的命令行，彻底封堵分片输入绕过 SafetyGuard */
  pendingLineBuffer: string;
  createdAt: Date;
  lastActiveAt: Date;
  idleTimer?: NodeJS.Timeout;
  dataListeners: Set<() => void>;
}

/**
 * PTY 会话服务配置选项
 */
export interface SessionServiceOptions {
  connectionPool: ConnectionPoolLike;
  safetyGuard?: SafetyGuard;
  outputTruncator?: OutputTruncator;
  /** 单会话最大缓冲字节数（默认 256KB） */
  maxBufferBytes?: number;
  /** 单会话空闲自动销毁超时（毫秒，默认 30 分钟；传 0 表示关闭） */
  idleTimeoutMs?: number;
}

/**
 * 模拟终端行编辑行为，将增量输入归约出所有即将提交执行的完整命令行及新的待提交余段
 */
function extractSubmittedLines(
  existingPending: string,
  incomingInput: string
): { submittedLines: string[]; nextPending: string } {
  const submittedLines: string[] = [];
  let pending = existingPending;

  for (let i = 0; i < incomingInput.length; i++) {
    const ch = incomingInput[i];
    if (ch === "\r" || ch === "\n") {
      // 合并 \r\n 为单次提交
      if (ch === "\r" && incomingInput[i + 1] === "\n") {
        i++;
      }
      if (pending.trim().length > 0) {
        submittedLines.push(pending);
      }
      pending = "";
    } else if (ch === "\x03" || ch === "\x15") {
      // Ctrl+C 或 Ctrl+U 清空当前行输入缓冲
      pending = "";
    } else if (ch === "\x7f" || ch === "\b") {
      // Backspace 退格删除上一字符
      pending = pending.slice(0, -1);
    } else if (ch >= " " || ch === "\t") {
      // 限制单行缓存体积避免异常灌入占满内存
      if (pending.length < 16_384) {
        pending += ch;
      }
    }
  }

  return { submittedLines, nextPending: pending };
}

/**
 * 远程交互式伪终端 (PTY) 会话服务
 */
export class SessionService {
  private connectionPool: ConnectionPoolLike;
  private safetyGuard: SafetyGuard;
  private outputTruncator: OutputTruncator;
  private maxBufferBytes: number;
  private idleTimeoutMs: number;
  private sessions = new Map<string, ActivePTYSession>();
  private idCounter = 1;
  private unsubscribeDisconnect?: () => void;

  public constructor(options: SessionServiceOptions) {
    this.connectionPool = options.connectionPool;
    this.safetyGuard = options.safetyGuard ?? new SafetyGuard();
    this.outputTruncator = options.outputTruncator ?? new OutputTruncator();
    this.maxBufferBytes = options.maxBufferBytes ?? DEFAULT_SESSION_MAX_BUFFER_BYTES;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_SESSION_IDLE_TIMEOUT_MS;

    // 监听底层物理 SSH 连接断开，级联清理所有关联 PTY 会话杜绝僵尸资源残留
    if (typeof this.connectionPool.onDisconnect === "function") {
      this.unsubscribeDisconnect = this.connectionPool.onDisconnect((connId) => {
        this.handleConnectionDisconnected(connId);
      });
    }
  }

  /**
   * 启动新的持久交互式 PTY 伪终端会话
   *
   * @param params 启动终端会话入参
   * @return 分配的 sessionId
   */
  public async startSession(params: SSHSessionStartParams): Promise<{ sessionId: string }> {
    const conn = await this.connectionPool.ensureConnection(params.connectionId);
    if (!conn) {
      const lastErr = this.connectionPool.getLastConnectionError();
      const detail = lastErr ? `。最近一次尝试建连失败原因: ${lastErr}` : "";
      throw new Error(
        `未找到可用的 SSH 连接 (${params.connectionId || "默认连接"})${detail}，请先通过 ssh_connect 建立连接`
      );
    }

    const sessionId = `pty_${this.idCounter++}_${Date.now()}`;
    const cols = params.cols || 120;
    const rows = params.rows || 30;

    return new Promise<{ sessionId: string }>((resolve, reject) => {
      conn.client.shell(
        {
          term: "xterm-256color",
          cols,
          rows,
        },
        (err, stream: ClientChannel) => {
          if (err) {
            return reject(new Error(`PTY 伪终端会话创建失败: ${err.message}`));
          }

          const now = new Date();
          const session: ActivePTYSession = {
            sessionId,
            connectionId: conn.id,
            stream,
            buffer: [],
            bufferBytes: 0,
            pendingLineBuffer: "",
            createdAt: now,
            lastActiveAt: now,
            dataListeners: new Set(),
          };

          stream.on("data", (chunk: Buffer | string) => {
            const text = Buffer.isBuffer(chunk) ? chunk.toString("utf-8") : String(chunk);
            this.appendBoundedOutput(session, text);
            session.lastActiveAt = new Date();
            this.resetIdleTimer(session);

            for (const listener of session.dataListeners) {
              try {
                listener();
              } catch {}
            }
          });

          stream.on("close", () => {
            this.cleanupSessionRecord(sessionId);
          });

          stream.on("error", (error: Error) => {
            process.stderr.write(`[mcp-server-ssh] PTY 终端会话 ${sessionId} 异常: ${error.message}\n`);
            this.cleanupSessionRecord(sessionId);
          });

          this.sessions.set(sessionId, session);
          this.resetIdleTimer(session);
          resolve({ sessionId });
        }
      );
    });
  }

  /**
   * 向指定 PTY 终端写入指令或控制字符并收集输出
   *
   * @param params 发送指令入参
   * @return 增量收集到的终端输出
   */
  public async sendInput(params: SSHSessionSendParams): Promise<{ sessionId: string; output: string }> {
    const session = this.sessions.get(params.sessionId);
    if (!session) {
      throw new Error(`未找到活跃的 PTY 终端会话 (${params.sessionId})，可能已被关闭或超时退出`);
    }

    // 1. 结合跨调用未提交行缓冲检验所有完整待提交命令行，彻底封堵分片绕过 SafetyGuard
    const { submittedLines, nextPending } = extractSubmittedLines(
      session.pendingLineBuffer,
      params.input
    );
    for (const line of submittedLines) {
      this.safetyGuard.assertSafe(line);
    }
    session.pendingLineBuffer = nextPending;
    session.lastActiveAt = new Date();
    this.resetIdleTimer(session);

    // 2. 清理历史旧缓存，准备收集本次增量响应
    session.buffer = [];
    session.bufferBytes = 0;

    // 3. 写入输入内容（支持发送控制字符如 '\x03' Ctrl+C）
    session.stream.write(params.input);

    // 4. 等待收集响应：支持 expectPattern 正则探测模式与经典 waitForMs 超时
    if (params.expectPattern) {
      let regex: RegExp;
      try {
        regex = new RegExp(params.expectPattern);
      } catch (err) {
        throw new Error(
          `非法的 expectPattern 正则表达式 ("${params.expectPattern}"): ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
      const maxTimeout = params.timeoutMs ?? 30000;

      await new Promise<void>((resolve, reject) => {
        let timer: NodeJS.Timeout;

        const checkMatch = () => {
          const currentText = session.buffer.join("");
          if (regex.test(currentText)) {
            clearTimeout(timer);
            session.dataListeners.delete(checkMatch);
            resolve();
          }
        };

        timer = setTimeout(() => {
          session.dataListeners.delete(checkMatch);
          reject(
            new Error(
              `等待交互式终端输出匹配模式超时（超时限制为 ${maxTimeout}ms，未匹配到模式: "${params.expectPattern}"）。`
            )
          );
        }, maxTimeout);

        session.dataListeners.add(checkMatch);
        checkMatch();
      });
    } else {
      const waitTime = params.waitForMs || 1000;
      await new Promise((resolve) => setTimeout(resolve, waitTime));
    }

    // 5. 读取并净化输出
    const rawOutput = session.buffer.join("");
    const processed = this.outputTruncator.process(rawOutput);

    return {
      sessionId: params.sessionId,
      output: processed.text,
    };
  }

  /**
   * 关闭指定的 PTY 终端会话并回收资源
   *
   * @param params 关闭会话参数
   * @return 关闭操作状态
   */
  public async closeSession(params: SSHSessionCloseParams): Promise<{ sessionId: string; closed: boolean }> {
    const session = this.sessions.get(params.sessionId);
    if (!session) {
      return { sessionId: params.sessionId, closed: false };
    }

    this.cleanupSessionRecord(params.sessionId);
    try {
      session.stream.end();
    } catch {}

    return { sessionId: params.sessionId, closed: true };
  }

  /**
   * 判断指定 sessionId 是否处于活跃状态
   */
  public hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  /**
   * 关闭所有活跃会话并注销连接断开监听
   */
  public async closeAll(): Promise<void> {
    if (this.unsubscribeDisconnect) {
      this.unsubscribeDisconnect();
      this.unsubscribeDisconnect = undefined;
    }
    const ids = Array.from(this.sessions.keys());
    for (const id of ids) {
      await this.closeSession({ sessionId: id });
    }
  }

  /**
   * 向会话输出缓冲追加文本并严格维持 maxBufferBytes 上限（丢弃最旧内容防 OOM）
   */
  private appendBoundedOutput(session: ActivePTYSession, text: string): void {
    const bytes = Buffer.byteLength(text, "utf-8");
    session.buffer.push(text);
    session.bufferBytes += bytes;

    while (session.bufferBytes > this.maxBufferBytes && session.buffer.length > 1) {
      const removed = session.buffer.shift()!;
      session.bufferBytes -= Buffer.byteLength(removed, "utf-8");
    }

    if (session.bufferBytes > this.maxBufferBytes && session.buffer.length === 1) {
      const buf = Buffer.from(session.buffer[0], "utf-8");
      const trimmed = buf.subarray(Math.max(0, buf.length - this.maxBufferBytes)).toString("utf-8");
      session.buffer[0] = trimmed;
      session.bufferBytes = Buffer.byteLength(trimmed, "utf-8");
    }
  }

  /**
   * 重置单会话空闲销毁定时器（unref 防止阻塞进程退出）
   */
  private resetIdleTimer(session: ActivePTYSession): void {
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }

    if (this.idleTimeoutMs > 0) {
      session.idleTimer = setTimeout(() => {
        process.stderr.write(
          `[mcp-server-ssh] PTY 终端会话 ${session.sessionId} 空闲超时 (${this.idleTimeoutMs}ms)，自动销毁回收\n`
        );
        void this.closeSession({ sessionId: session.sessionId });
      }, this.idleTimeoutMs);
      if (typeof session.idleTimer.unref === "function") {
        session.idleTimer.unref();
      }
    }
  }

  /**
   * 清理内存记录与定时器
   */
  private cleanupSessionRecord(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }
    session.dataListeners.clear();
    this.sessions.delete(sessionId);
  }

  /**
   * 底层物理连接断开时级联清理所有关联 PTY 会话
   */
  private handleConnectionDisconnected(connectionId: string): void {
    for (const [id, session] of this.sessions.entries()) {
      if (session.connectionId === connectionId) {
        void this.closeSession({ sessionId: id });
      }
    }
  }
}
