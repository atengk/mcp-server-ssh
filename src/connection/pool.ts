/**
 * SSH 多主机连接池与连接生命周期管理器
 *
 * 内置主机指纹全链路校验 (ADR-0018)、多跳 ProxyJump、Singleflight 并发建连去重、
 * 防爆熔断器、最大连接数与空闲回收，以及操作前透明重连 (Transparent Reconnect)。
 *
 * @author Ateng
 * @since 2026-10-14
 */

import { Client, type ConnectConfig } from "ssh2";
import { HostKeyVerifier, type HostKeyPolicy } from "../security/host-key-verifier.js";
import { parseHostPort } from "../security/target-guard.js";
import type { ConnectionInfo, ProxyJumpOptions, SSHConnectParams } from "../types/connection.js";
import {
  ConnectionCircuitBreaker,
  DEFAULT_COOLDOWN_MS,
  DEFAULT_CONNECT_TIMEOUT_MS,
  HostInCooldownError,
  type CircuitBreakerFailureRecord,
  type ConnectionCircuitBreakerOptions,
} from "./circuit-breaker.js";
import { SSHConfigParser } from "./config-parser.js";
import { CredentialResolver } from "./credentials.js";

export {
  ConnectionCircuitBreaker,
  DEFAULT_COOLDOWN_MS,
  DEFAULT_CONNECT_TIMEOUT_MS,
  HostInCooldownError,
  type CircuitBreakerFailureRecord,
  type ConnectionCircuitBreakerOptions,
};

/**
 * 默认最大活跃连接数上限
 */
export const DEFAULT_MAX_CONNECTIONS = 50;

/**
 * 受管连接内部实例对象
 */
export interface ManagedConnection {
  /** 连接唯一标识符 */
  id: string;
  /** 底层 ssh2 Client 实例 */
  client: Client;
  /** 连接元数据信息 */
  info: ConnectionInfo;
  /** 首跳跳板机中继 ssh2 实例（向后兼容保留） */
  jumpClient?: Client;
  /** 完整多跳跳板机中继 ssh2 实例链（按建立顺序排列，断开时逆序释放） */
  jumpClients?: Client[];
  /** 可选的建连密码（用于非交互式 Sudo 提权复用；显式断开时立即擦除） */
  password?: string;
  /** 连接维度缓存的远端可用登录 Shell 类型 (ADR-0020) */
  detectedShell?: "bash" | "sh-login" | "sh";
  /** 最近活跃时间戳（毫秒，用于空闲回收） */
  lastActiveMs?: number;
}

/**
 * 连接池初始化选项
 */
export interface ConnectionPoolOptions {
  /** 可选的 Client 构造工厂函数（主要用于单测 Mock） */
  clientFactory?: () => Client;
  /** 可选的 ~/.ssh/config 配置文件解析器实例 */
  configParser?: SSHConfigParser;
  /** 可选的主机凭据解析器实例 */
  credentialResolver?: CredentialResolver;
  /** 可选的宿主机防爆连接熔断器实例 */
  circuitBreaker?: ConnectionCircuitBreaker;
  /** 熔断冷却期时长（毫秒），默认 60000ms */
  cooldownMs?: number;
  /** 默认连接探测超时时长（毫秒），未显式传入 readyTimeout 时使用 */
  connectTimeoutMs?: number;
  /** 服务端强制绑定的 SSH 主机指纹校验器 (ADR-0018) */
  hostKeyVerifier?: HostKeyVerifier;
  /** 便捷配置主机指纹策略（未直接传 hostKeyVerifier 时生效，默认 "warn"） */
  hostKeyPolicy?: HostKeyPolicy;
  /** 自定义 known_hosts 路径 */
  knownHostsPath?: string;
  /** 最大活跃连接数上限，默认 50 */
  maxConnections?: number;
  /** 非默认连接空闲自动回收时长（毫秒，默认 0 表示关闭） */
  connectionIdleTimeoutMs?: number;
}

/**
 * 连接池通用抽象接口（由 ConnectionPool 与 ScopedConnectionPool 共同实现）
 */
export interface ConnectionPoolLike {
  connect(params: SSHConnectParams, internalOptions?: { reconnectable?: boolean }): Promise<ConnectionInfo>;
  disconnect(connectionId: string): Promise<boolean>;
  listConnections(): ConnectionInfo[];
  getConnection(connectionId?: string): ManagedConnection | undefined;
  ensureConnection(connectionId?: string): Promise<ManagedConnection | undefined>;
  setDefaultConnection(connectionId: string): boolean;
  closeAll(): Promise<void>;
  getCircuitBreaker(): ConnectionCircuitBreaker;
  listFailedTargets(): CircuitBreakerFailureRecord[];
  onDisconnect(listener: (connectionId: string) => void): () => void;
  getLastConnectionError(): string | null;
}

/**
 * SSH 多主机连接池与路由管理器
 */
export class ConnectionPool implements ConnectionPoolLike {
  private connections = new Map<string, ManagedConnection>();
  private defaultConnectionId: string | null = null;
  private idCounter = 1;
  private clientFactory: () => Client;
  private configParser: SSHConfigParser;
  private credentialResolver: CredentialResolver;
  private circuitBreaker: ConnectionCircuitBreaker;
  private hostKeyVerifier: HostKeyVerifier;
  private connectTimeoutMs: number;
  private maxConnections: number;
  private connectionIdleTimeoutMs: number;
  private lastConnectionError: string | null = null;
  private disconnectListeners = new Set<(connectionId: string) => void>();

  /** Singleflight 并发建连去重表：防止同目标并发建连互相覆盖或产生重复握手 */
  private inFlightConnects = new Map<string, Promise<ConnectionInfo>>();

  /**
   * 仅针对静态预建连或 sshConfigAlias 连接保留的操作前透明重连参数快照；
   * 显式 ssh_disconnect 会永久抹除此记录与密码，杜绝断后误重连。
   */
  private reconnectSpecs = new Map<string, SSHConnectParams>();
  private droppedReconnectableIds = new Set<string>();
  private lastDroppedDefaultId: string | null = null;

  /** 可选的非默认连接空闲巡检定时器（unref 避免阻塞进程退出） */
  private idleReaperTimer?: NodeJS.Timeout;

  public constructor(options?: ConnectionPoolOptions) {
    this.clientFactory = options?.clientFactory ?? (() => new Client());
    this.configParser = options?.configParser ?? new SSHConfigParser();
    this.credentialResolver = options?.credentialResolver ?? new CredentialResolver();
    this.circuitBreaker =
      options?.circuitBreaker ??
      new ConnectionCircuitBreaker({ cooldownMs: options?.cooldownMs });
    this.hostKeyVerifier =
      options?.hostKeyVerifier ??
      new HostKeyVerifier({
        policy: options?.hostKeyPolicy ?? "warn",
        knownHostsPath: options?.knownHostsPath,
      });
    this.connectTimeoutMs = options?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.maxConnections = options?.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
    this.connectionIdleTimeoutMs = options?.connectionIdleTimeoutMs ?? 0;

    if (this.connectionIdleTimeoutMs > 0) {
      const checkInterval = Math.max(1000, Math.min(30_000, Math.floor(this.connectionIdleTimeoutMs / 2)));
      this.idleReaperTimer = setInterval(() => {
        this.reapIdleConnections();
      }, checkInterval);
      if (typeof this.idleReaperTimer.unref === "function") {
        this.idleReaperTimer.unref();
      }
    }
  }

  /**
   * 获取当前连接池绑定的主机指纹校验器
   */
  public getHostKeyVerifier(): HostKeyVerifier {
    return this.hostKeyVerifier;
  }

  /**
   * 获取当前连接池绑定的熔断器实例
   *
   * @return 连接熔断器实例
   */
  public getCircuitBreaker(): ConnectionCircuitBreaker {
    return this.circuitBreaker;
  }

  /**
   * 列出当前所有处于熔断状态的目标主机记录
   *
   * @return 熔断状态快照列表（无匹配时返回空数组）
   */
  public listFailedTargets(): CircuitBreakerFailureRecord[] {
    return this.circuitBreaker.listFailureRecords();
  }

  /**
   * 注册连接关闭/断开生命周期监听器
   *
   * @param listener 当连接断开时触发的回调函数
   * @return 注销该监听器的解绑函数
   */
  public onDisconnect(listener: (connectionId: string) => void): () => void {
    this.disconnectListeners.add(listener);
    return () => {
      this.disconnectListeners.delete(listener);
    };
  }

  /**
   * 获取最近一次尝试建立连接失败的错误信息
   *
   * @return 最近一次尝试建连失败的错误详情或 null
   */
  public getLastConnectionError(): string | null {
    return this.lastConnectionError;
  }

  /**
   * 建立新的 SSH 连接并加入连接池（内置 Singleflight 去重、多跳 Jump Host、主机指纹校验与熔断保护）
   *
   * @param params 业务连接参数
   * @param internalOptions 内部生命周期选项（如标记静态预建连允许意外断线透明重连）
   * @return 建立后的连接信息对象
   * @throws 当网络连接超时、鉴权失败、指纹校验失败或超过最大连接数时抛出异常
   */
  public async connect(
    params: SSHConnectParams,
    internalOptions?: { reconnectable?: boolean }
  ): Promise<ConnectionInfo> {
    // 1. 若指定了 Host 别名，先解析得出规范去重键
    const effectivePreview = this.resolveEffectiveParams(params);
    const dedupKey =
      params.connectionId ||
      params.sshConfigAlias ||
      (effectivePreview.host
        ? `${effectivePreview.username ?? ""}@${effectivePreview.host}:${effectivePreview.port || 22}`
        : undefined);

    // 2. Singleflight 并发建连去重：同一目标已有握手在途时直接复用其 Promise
    if (dedupKey && this.inFlightConnects.has(dedupKey)) {
      return this.inFlightConnects.get(dedupKey)!;
    }

    const connectPromise = this.performConnect(params, internalOptions).finally(() => {
      if (dedupKey) {
        this.inFlightConnects.delete(dedupKey);
      }
    });

    if (dedupKey) {
      this.inFlightConnects.set(dedupKey, connectPromise);
    }

    return connectPromise;
  }

  /**
   * 合并 sshConfigAlias 与显式连接覆盖参数
   */
  private resolveEffectiveParams(params: SSHConnectParams): SSHConnectParams {
    let effectiveParams: SSHConnectParams = { ...params };
    if (params.sshConfigAlias) {
      const aliasConfig = this.configParser.resolveHost(params.sshConfigAlias);
      if (aliasConfig) {
        const definedOverrides = Object.fromEntries(
          Object.entries(params).filter(([, value]) => value !== undefined)
        ) as Partial<SSHConnectParams>;
        effectiveParams = {
          ...aliasConfig,
          ...definedOverrides,
          port: params.port ?? aliasConfig.port ?? 22,
          // 凭证瀑布流：SSH Config IdentityFile 优先于全局默认私钥
          privateKey: aliasConfig.privateKey ?? params.privateKey,
          username: params.username ?? aliasConfig.username,
        };
      }
    }
    return effectiveParams;
  }

  /**
   * 执行底层单次建连全流程
   */
  private async performConnect(
    params: SSHConnectParams,
    internalOptions?: { reconnectable?: boolean }
  ): Promise<ConnectionInfo> {
    let targetKey: string | undefined;
    const jumpClients: Client[] = [];

    try {
      const effectiveParams = this.resolveEffectiveParams(params);

      if (!effectiveParams.host) {
        throw new Error("无法建立连接：未指定目标主机地址 (host) 且别名解析失败");
      }

      if (effectiveParams.readyTimeout === undefined && this.connectTimeoutMs !== undefined) {
        effectiveParams.readyTimeout = this.connectTimeoutMs;
      }

      // 1. 计算熔断器追踪标识并在分配底层 Socket 前执行冷却期拦截 (Fail-Fast)
      targetKey =
        params.sshConfigAlias ||
        `${effectiveParams.host}:${effectiveParams.port || 22}`;
      if (params.bypassCooldown !== true) {
        this.circuitBreaker.assertCanConnect(targetKey);
      }

      // 2. 确定 connectionId 并校验最大活跃连接数上限
      const connectionId = effectiveParams.connectionId || `conn_${this.idCounter++}`;
      const isReplacingExisting = this.connections.has(connectionId);

      if (!isReplacingExisting && this.connections.size >= this.maxConnections) {
        throw new Error(
          `连接池已达到最大活跃连接数上限 (${this.maxConnections})，请先断开闲置连接或调高 MCP_SSH_MAX_CONNECTIONS`
        );
      }

      if (isReplacingExisting) {
        await this.disconnect(connectionId);
      }

      // 3. 处理单跳或多跳链式 ProxyJump (Jump Host) 堡垒机中继
      let streamSocket: any;
      if (effectiveParams.proxyJump) {
        const jumpHops = this.parseProxyJumpChain(effectiveParams.proxyJump);

        for (let i = 0; i < jumpHops.length; i++) {
          const hop = jumpHops[i];
          if (hop.readyTimeout === undefined && effectiveParams.readyTimeout !== undefined) {
            hop.readyTimeout = effectiveParams.readyTimeout;
          }

          let hopHostKeyRejectReason: string | undefined;
          const hopCreds = await this.credentialResolver.resolve(hop, {
            hostKeyVerifier: this.hostKeyVerifier,
            onHostKeyReject: (reason) => {
              hopHostKeyRejectReason = reason;
            },
          });

          if (streamSocket) {
            hopCreds.sock = streamSocket;
          }

          const hopClient = await this.createClientInstance(hopCreds, () => hopHostKeyRejectReason);
          jumpClients.push(hopClient);

          // 计算下一跳地址（中间跳指向下一跳堡垒机，最后一跳指向最终目标主机）
          const nextHost = i + 1 < jumpHops.length ? jumpHops[i + 1].host! : effectiveParams.host!;
          const nextPort =
            i + 1 < jumpHops.length ? jumpHops[i + 1].port || 22 : effectiveParams.port || 22;

          streamSocket = await new Promise((resolve, reject) => {
            hopClient.forwardOut("127.0.0.1", 0, nextHost, nextPort, (err, stream) => {
              if (err) {
                reject(
                  new Error(
                    `跳板机中继转发建立失败 (${hop.host}:${hop.port || 22} -> ${nextHost}:${nextPort}): ${err.message}`
                  )
                );
              } else {
                resolve(stream);
              }
            });
          });
        }
      }

      // 4. 解析最终目标主机的认证凭据并绑定服务端强制主机指纹校验器
      let targetHostKeyRejectReason: string | undefined;
      const targetConfig = await this.credentialResolver.resolve(effectiveParams, {
        hostKeyVerifier: this.hostKeyVerifier,
        onHostKeyReject: (reason) => {
          targetHostKeyRejectReason = reason;
        },
      });
      if (streamSocket) {
        targetConfig.sock = streamSocket;
      }

      // 5. 建立最终目标主机连接
      const client = await this.createClientInstance(targetConfig, () => targetHostKeyRejectReason);

      // 6. 监听断开与异常事件以实施连接池自愈与级联清理
      client.on("close", () => {
        this.handleConnectionClosed(connectionId, client);
      });
      client.on("error", (err) => {
        process.stderr.write(`[mcp-server-ssh] 连接 ${connectionId} 发生异常: ${err.message}\n`);
      });

      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      const shouldSetDefault = effectiveParams.setAsDefault ?? (this.defaultConnectionId === null);

      const info: ConnectionInfo = {
        connectionId,
        host: effectiveParams.host,
        port: effectiveParams.port || 22,
        username: targetConfig.username || "root",
        isDefault: shouldSetDefault,
        connectedAt: now,
        lastActiveAt: now,
      };

      const managed: ManagedConnection = {
        id: connectionId,
        client,
        info,
        jumpClient: jumpClients[0],
        jumpClients: jumpClients.length > 0 ? jumpClients : undefined,
        password: targetConfig.password,
        lastActiveMs: nowMs,
      };

      this.connections.set(connectionId, managed);
      this.droppedReconnectableIds.delete(connectionId);

      // 记录支持透明重连的配置快照（静态预建连或 ~/.ssh/config 别名连接）
      if (internalOptions?.reconnectable || params.sshConfigAlias) {
        const snapshot: SSHConnectParams = {
          ...params,
          connectionId,
          setAsDefault: shouldSetDefault,
          bypassCooldown: false,
        };
        this.reconnectSpecs.set(connectionId, snapshot);
      }

      if (shouldSetDefault) {
        this.setDefaultConnection(connectionId);
        this.lastDroppedDefaultId = null;
      }

      this.circuitBreaker.recordSuccess(targetKey);
      this.lastConnectionError = null;
      return info;
    } catch (err) {
      // 逆序释放所有已建立的跳板机连接，杜绝 FD 泄漏
      for (let i = jumpClients.length - 1; i >= 0; i--) {
        this.safeReleaseClient(jumpClients[i]);
      }
      if (targetKey && !(err instanceof HostInCooldownError)) {
        this.circuitBreaker.recordFailure(targetKey, err);
      }
      this.lastConnectionError = err instanceof Error ? err.message : String(err);
      throw err;
    }
  }

  /**
   * 显式关闭并移除指定的连接，同时永久擦除其透明重连快照与内存密码
   *
   * @param connectionId 待关闭的连接标识
   * @return 是否成功关闭已有连接
   */
  public async disconnect(connectionId: string): Promise<boolean> {
    // 显式断开：永久清除透明重连元数据，绝不自动复活
    this.reconnectSpecs.delete(connectionId);
    this.droppedReconnectableIds.delete(connectionId);
    if (this.lastDroppedDefaultId === connectionId) {
      this.lastDroppedDefaultId = null;
    }

    const conn = this.connections.get(connectionId);
    if (!conn) {
      return false;
    }

    // 立即擦除内存密码引用
    conn.password = undefined;

    this.connections.delete(connectionId);
    this.safeReleaseClient(conn.client);

    if (conn.jumpClients && conn.jumpClients.length > 0) {
      for (let i = conn.jumpClients.length - 1; i >= 0; i--) {
        this.safeReleaseClient(conn.jumpClients[i]);
      }
    } else if (conn.jumpClient) {
      this.safeReleaseClient(conn.jumpClient);
    }

    this.notifyDisconnect(connectionId);

    // 若关闭的是当前默认连接，则尝试切换至剩余连接中的第一个
    if (this.defaultConnectionId === connectionId) {
      const remainingKeys = Array.from(this.connections.keys());
      if (remainingKeys.length > 0) {
        this.setDefaultConnection(remainingKeys[0]);
      } else {
        this.defaultConnectionId = null;
      }
    }

    return true;
  }

  /**
   * 列出当前所有活跃连接状态
   *
   * @return 活跃连接列表
   */
  public listConnections(): ConnectionInfo[] {
    const list: ConnectionInfo[] = [];
    for (const [id, conn] of this.connections.entries()) {
      list.push({
        ...conn.info,
        isDefault: id === this.defaultConnectionId,
      });
    }
    return list;
  }

  /**
   * 获取指定的活跃连接实例；若未指定 connectionId 则自动路由到默认连接
   *
   * @param connectionId 可选连接标识
   * @return 受管连接实例或 undefined
   */
  public getConnection(connectionId?: string): ManagedConnection | undefined {
    const targetId = connectionId || this.defaultConnectionId;
    if (!targetId) {
      return undefined;
    }
    const conn = this.connections.get(targetId);
    if (conn) {
      const nowMs = Date.now();
      conn.lastActiveMs = nowMs;
      conn.info.lastActiveAt = new Date(nowMs).toISOString();
    }
    return conn;
  }

  /**
   * 确保目标连接处于活跃可用状态；若属于意外断连的静态预建连或别名连接，
   * 在下发远程操作前透明重建物理链路（受熔断器与 Singleflight 保护，绝不重放已发命令）。
   *
   * @param connectionId 可选目标连接标识
   * @return 可用的受管连接实例或 undefined
   */
  public async ensureConnection(connectionId?: string): Promise<ManagedConnection | undefined> {
    const existing = this.getConnection(connectionId);
    if (existing) {
      return existing;
    }

    const candidateId = connectionId || this.lastDroppedDefaultId;
    if (!candidateId || !this.droppedReconnectableIds.has(candidateId)) {
      return undefined;
    }

    const spec = this.reconnectSpecs.get(candidateId);
    if (!spec) {
      return undefined;
    }

    process.stderr.write(
      `[mcp-server-ssh] 检测到受管连接 "${candidateId}" 意外断开，正在执行操作前透明重连...\n`
    );

    await this.connect(
      {
        ...spec,
        connectionId: candidateId,
        setAsDefault: candidateId === this.lastDroppedDefaultId || this.defaultConnectionId === null,
        bypassCooldown: false,
      },
      { reconnectable: true }
    );

    return this.getConnection(candidateId);
  }

  /**
   * 将指定连接设为默认活跃连接
   *
   * @param connectionId 连接标识
   * @return 是否设置成功
   */
  public setDefaultConnection(connectionId: string): boolean {
    if (!this.connections.has(connectionId)) {
      return false;
    }
    this.defaultConnectionId = connectionId;
    for (const [id, conn] of this.connections.entries()) {
      conn.info.isDefault = id === connectionId;
    }
    return true;
  }

  /**
   * 关闭所有活跃连接、跳板机与后台定时器
   */
  public async closeAll(): Promise<void> {
    if (this.idleReaperTimer) {
      clearInterval(this.idleReaperTimer);
      this.idleReaperTimer = undefined;
    }
    const keys = Array.from(this.connections.keys());
    for (const key of keys) {
      await this.disconnect(key);
    }
    this.reconnectSpecs.clear();
    this.droppedReconnectableIds.clear();
    this.lastDroppedDefaultId = null;
  }

  /**
   * 回收超时的空闲非默认连接，释放宿主机句柄资源
   */
  private reapIdleConnections(): void {
    if (this.connectionIdleTimeoutMs <= 0) {
      return;
    }
    const now = Date.now();
    for (const [id, conn] of this.connections.entries()) {
      if (id === this.defaultConnectionId) {
        continue;
      }
      const lastActive = conn.lastActiveMs ?? Date.parse(conn.info.lastActiveAt);
      if (now - lastActive >= this.connectionIdleTimeoutMs) {
        process.stderr.write(
          `[mcp-server-ssh] 连接 ${id} 空闲超过 ${this.connectionIdleTimeoutMs}ms，已自动回收释放资源\n`
        );
        void this.disconnect(id);
      }
    }
  }

  /**
   * 底层通过 Promise 包装异步建连过程，实施主动超时守卫与底层 Socket 资源即刻释放
   */
  private createClientInstance(
    config: ConnectConfig,
    getHostKeyRejectReason?: () => string | undefined
  ): Promise<Client> {
    return new Promise((resolve, reject) => {
      const client = this.clientFactory();
      let isSettled = false;
      const timeoutMs = config.readyTimeout ?? this.connectTimeoutMs;

      const timeoutTimer = setTimeout(() => {
        if (!isSettled) {
          isSettled = true;
          cleanup();
          this.safeReleaseClient(client);
          reject(
            new Error(
              `SSH 连接探测超时 (${timeoutMs}ms): ${config.host ?? "unknown"}:${config.port ?? 22}`
            )
          );
        }
      }, timeoutMs);

      const onReady = () => {
        if (!isSettled) {
          isSettled = true;
          cleanup();
          resolve(client);
        }
      };

      const onError = (err: Error) => {
        if (!isSettled) {
          isSettled = true;
          cleanup();
          this.safeReleaseClient(client);
          const rejectReason = getHostKeyRejectReason?.();
          reject(rejectReason ? new Error(rejectReason) : err);
        }
      };

      const cleanup = () => {
        clearTimeout(timeoutTimer);
        client.removeListener("ready", onReady);
        client.removeListener("error", onError);
      };

      client.once("ready", onReady);
      client.once("error", onError);

      try {
        client.connect(config);
      } catch (err) {
        onError(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /**
   * 安全关闭并立即销毁底层 SSH2 Client 实例与关联 Socket
   */
  private safeReleaseClient(client: Client): void {
    try {
      client.end();
    } catch {
      // 忽略已断开连接的二次关闭异常
    }
    try {
      (client as any).destroy?.();
    } catch {
      // 忽略底层 Socket 销毁阶段异常
    }
  }

  /**
   * 解析单跳或多跳链式 ProxyJump 参数（支持结构化对象、逗号分隔多跳、~/.ssh/config 别名及 IPv6 [host]:port）
   */
  private parseProxyJumpChain(proxyJump: string | ProxyJumpOptions): SSHConnectParams[] {
    if (typeof proxyJump === "object" && proxyJump !== null) {
      return [
        {
          host: proxyJump.host,
          port: proxyJump.port,
          username: proxyJump.username,
          password: proxyJump.password,
          privateKey: proxyJump.privateKey,
          passphrase: proxyJump.passphrase,
          setAsDefault: false,
        },
      ];
    }

    const segments = proxyJump
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    return segments.map((seg) => this.parseSingleProxyJumpTarget(seg));
  }

  /**
   * 解析单跳 ProxyJump 目标（支持 ~/.ssh/config 别名、user@[ipv6]:port 与 user@host:port）
   */
  private parseSingleProxyJumpTarget(hopExpr: string): SSHConnectParams {
    const aliasResolved = this.configParser.resolveHost(hopExpr);
    if (aliasResolved) {
      return { ...aliasResolved, setAsDefault: false };
    }

    let remaining = hopExpr.trim();
    let username: string | undefined;
    const atIndex = remaining.lastIndexOf("@");
    if (atIndex > 0) {
      username = remaining.slice(0, atIndex);
      remaining = remaining.slice(atIndex + 1);
    }

    const parsed = parseHostPort(remaining);
    return {
      host: parsed.host,
      port: parsed.port ?? 22,
      username,
      setAsDefault: false,
    };
  }

  /**
   * 处理远端非预期主动关闭连接事件（保留可重连标记并触发级联清理）
   */
  private handleConnectionClosed(connectionId: string, closedClient: Client): void {
    const current = this.connections.get(connectionId);
    // 防止旧连接关闭事件误删已被替换的新连接
    if (!current || current.client !== closedClient) {
      return;
    }

    this.connections.delete(connectionId);

    // 释放关联跳板机避免僵尸中继驻留
    if (current.jumpClients && current.jumpClients.length > 0) {
      for (let i = current.jumpClients.length - 1; i >= 0; i--) {
        this.safeReleaseClient(current.jumpClients[i]);
      }
    } else if (current.jumpClient) {
      this.safeReleaseClient(current.jumpClient);
    }

    // 若此连接具备透明重连资格，标记为意外断连待自愈
    if (this.reconnectSpecs.has(connectionId)) {
      this.droppedReconnectableIds.add(connectionId);
      if (this.defaultConnectionId === connectionId) {
        this.lastDroppedDefaultId = connectionId;
      }
    }

    this.notifyDisconnect(connectionId);

    if (this.defaultConnectionId === connectionId) {
      const remainingKeys = Array.from(this.connections.keys());
      this.defaultConnectionId = remainingKeys.length > 0 ? remainingKeys[0] : null;
    }
  }

  /**
   * 通知所有断开监听器
   */
  private notifyDisconnect(connectionId: string): void {
    for (const listener of this.disconnectListeners) {
      try {
        listener(connectionId);
      } catch (err) {
        process.stderr.write(
          `[mcp-server-ssh] 断开监听器执行异常: ${err instanceof Error ? err.message : String(err)}\n`
        );
      }
    }
  }
}
