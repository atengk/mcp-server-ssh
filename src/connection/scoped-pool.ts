/**
 * 网络模式会话级连接池隔离适配器 (Session-Scoped Isolation, ADR-0019)
 *
 * 允许多个已鉴权网络客户端共享启动期预建连，同时将每个客户端会话的默认连接路由、
 * 动态 ssh_connect 连接及其凭据严格私有隔离，并在会话断开时级联释放私有连接。
 *
 * @author Ateng
 * @since 2026-12-23
 */

import type { ConnectionInfo, SSHConnectParams } from "../types/connection.js";
import type {
  CircuitBreakerFailureRecord,
  ConnectionCircuitBreaker,
} from "./circuit-breaker.js";
import {
  ConnectionPool,
  type ConnectionPoolLike,
  type ConnectionPoolOptions,
  type ManagedConnection,
} from "./pool.js";

/**
 * 会话级隔离连接池构造选项
 */
export interface ScopedConnectionPoolOptions {
  /** 全局只读共享预建连池 */
  sharedPool: ConnectionPool;
  /** 构造当前会话私有动态连接池时的透传选项 */
  privatePoolOptions?: ConnectionPoolOptions;
}

/**
 * 网络客户端会话级连接池适配器
 */
export class ScopedConnectionPool implements ConnectionPoolLike {
  private readonly sharedPool: ConnectionPool;
  private readonly privatePool: ConnectionPool;
  private sessionDefaultConnectionId: string | null = null;

  public constructor(options: ScopedConnectionPoolOptions) {
    this.sharedPool = options.sharedPool;
    this.privatePool = new ConnectionPool({
      circuitBreaker: options.sharedPool.getCircuitBreaker(),
      hostKeyVerifier: options.sharedPool.getHostKeyVerifier(),
      ...options.privatePoolOptions,
    });
  }

  /**
   * 在当前会话私有连接池中发起动态建连，绝不污染共享预建连连接池及其他会话路由
   */
  public async connect(
    params: SSHConnectParams,
    internalOptions?: { reconnectable?: boolean }
  ): Promise<ConnectionInfo> {
    const info = await this.privatePool.connect(
      {
        ...params,
        setAsDefault: params.setAsDefault ?? true,
      },
      internalOptions
    );

    if (params.setAsDefault !== false || this.resolveEffectiveDefaultId() === null) {
      this.sessionDefaultConnectionId = info.connectionId;
      info.isDefault = true;
    }

    return info;
  }

  /**
   * 仅允许关闭当前会话私有连接，阻止跨会话误断开管理员预建的共享连接
   */
  public async disconnect(connectionId: string): Promise<boolean> {
    if (this.privatePool.getConnection(connectionId)) {
      const closed = await this.privatePool.disconnect(connectionId);
      if (this.sessionDefaultConnectionId === connectionId) {
        this.sessionDefaultConnectionId = null;
      }
      return closed;
    }

    if (this.sharedPool.getConnection(connectionId)) {
      throw new Error(
        `[mcp-server-ssh] 会话隔离保护: 连接 "${connectionId}" 属于全局共享预建连，禁止在单个网络会话中断开`
      );
    }

    return false;
  }

  /**
   * 合并列出共享预建连与当前会话私有连接，并严格按本会话路由计算 isDefault
   */
  public listConnections(): ConnectionInfo[] {
    const effectiveDefault = this.resolveEffectiveDefaultId();
    const merged = new Map<string, ConnectionInfo>();

    for (const conn of this.sharedPool.listConnections()) {
      merged.set(conn.connectionId, {
        ...conn,
        isDefault: conn.connectionId === effectiveDefault,
      });
    }
    for (const conn of this.privatePool.listConnections()) {
      merged.set(conn.connectionId, {
        ...conn,
        isDefault: conn.connectionId === effectiveDefault,
      });
    }

    return Array.from(merged.values());
  }

  /**
   * 优先查当前会话私有连接，再回退共享预建连
   */
  public getConnection(connectionId?: string): ManagedConnection | undefined {
    const targetId = connectionId || this.resolveEffectiveDefaultId();
    if (!targetId) {
      return undefined;
    }
    return this.privatePool.getConnection(targetId) ?? this.sharedPool.getConnection(targetId);
  }

  /**
   * 确保连接可用（支持私有与共享连接的意外断线透明重连）
   */
  public async ensureConnection(connectionId?: string): Promise<ManagedConnection | undefined> {
    if (connectionId) {
      const priv = await this.privatePool.ensureConnection(connectionId);
      if (priv) return priv;
      return this.sharedPool.ensureConnection(connectionId);
    }

    const effectiveDefault = this.resolveEffectiveDefaultId();
    if (effectiveDefault) {
      const priv = await this.privatePool.ensureConnection(effectiveDefault);
      if (priv) return priv;
      return this.sharedPool.ensureConnection(effectiveDefault);
    }

    return this.sharedPool.ensureConnection();
  }

  /**
   * 仅更新当前会话自身的默认连接指针
   */
  public setDefaultConnection(connectionId: string): boolean {
    if (
      !this.privatePool.getConnection(connectionId) &&
      !this.sharedPool.getConnection(connectionId)
    ) {
      return false;
    }
    this.sessionDefaultConnectionId = connectionId;
    return true;
  }

  /**
   * 仅释放当前会话的全部私有动态连接，保持全局共享预建连完好
   */
  public async closeAll(): Promise<void> {
    this.sessionDefaultConnectionId = null;
    await this.privatePool.closeAll();
  }

  public getCircuitBreaker(): ConnectionCircuitBreaker {
    return this.sharedPool.getCircuitBreaker();
  }

  public listFailedTargets(): CircuitBreakerFailureRecord[] {
    return this.sharedPool.listFailedTargets();
  }

  public onDisconnect(listener: (connectionId: string) => void): () => void {
    const unsubPriv = this.privatePool.onDisconnect(listener);
    const unsubShared = this.sharedPool.onDisconnect(listener);
    return () => {
      unsubPriv();
      unsubShared();
    };
  }

  public getLastConnectionError(): string | null {
    return this.privatePool.getLastConnectionError() ?? this.sharedPool.getLastConnectionError();
  }

  private resolveEffectiveDefaultId(): string | null {
    if (this.sessionDefaultConnectionId) {
      if (
        this.privatePool.getConnection(this.sessionDefaultConnectionId) ||
        this.sharedPool.getConnection(this.sessionDefaultConnectionId)
      ) {
        return this.sessionDefaultConnectionId;
      }
    }
    const privList = this.privatePool.listConnections();
    if (privList.length > 0) {
      const privDefault = privList.find((c) => c.isDefault);
      return (privDefault ?? privList[0]).connectionId;
    }
    const sharedList = this.sharedPool.listConnections();
    if (sharedList.length > 0) {
      const sharedDefault = sharedList.find((c) => c.isDefault);
      return (sharedDefault ?? sharedList[0]).connectionId;
    }
    return null;
  }
}
