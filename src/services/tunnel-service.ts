/**
 * SSH 本地/远程端口转发与 SOCKS5 动态代理隧道生命周期管理服务
 *
 * 具备对称回环约束防 SSRF、全链路 Target Allowlist 校验 (ADR-0019)、
 * 完整 TCP 粘包/分包缓冲的 RFC 1928 SOCKS5 协议解析（含标准 IPv6 格式化）及双向句柄关闭防护。
 *
 * @author Ateng
 * @since 2026-10-14
 */

import net from "node:net";
import type { ConnectionPoolLike } from "../connection/pool.js";
import { validateSocks5Target, validateTunnelEndpoints } from "../security/target-guard.js";
import type {
  SSHForwardPortParams,
  SSHTunnelCloseParams,
  TunnelInfo,
} from "../types/tunnel.js";

/**
 * 活跃隧道内部运行实例
 */
interface ActiveTunnelInstance {
  tunnelId: string;
  type: "local" | "remote" | "socks5";
  connectionId: string;
  server?: net.Server;
  localHost: string;
  localPort: number;
  remoteHost: string;
  remotePort: number;
  idleTimeoutSeconds: number;
  activeSockets: Set<net.Socket>;
  bytesTransferred: number;
  createdAt: Date;
  lastActiveAt: Date;
  idleTimer?: NodeJS.Timeout;
  cleanup?: () => Promise<void> | void;
}

/**
 * 隧道服务初始化配置选项
 */
export interface TunnelServiceOptions {
  connectionPool: ConnectionPoolLike;
  /** 允许的远端转发目标白名单 (ADR-0019) */
  allowedTargets?: string[];
  /** 是否允许绑定/暴露非回环地址（默认 false） */
  allowNonLoopbackTunnel?: boolean;
}

/**
 * 将 16 字节原始二进制缓冲格式化为合法标准 IPv6 字符串（8 组冒号分隔十六进制）
 */
export function formatIpv6Bytes(buf: Buffer): string {
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) {
    groups.push(buf.readUInt16BE(i).toString(16));
  }
  return groups.join(":");
}

/**
 * 远程内网穿透与受管 SSH 端口转发服务
 */
export class TunnelService {
  private connectionPool: ConnectionPoolLike;
  private allowedTargets?: string[];
  private allowNonLoopbackTunnel: boolean;
  private tunnels = new Map<string, ActiveTunnelInstance>();
  private idCounter = 1;
  private unsubscribeDisconnect?: () => void;

  public constructor(options: TunnelServiceOptions) {
    this.connectionPool = options.connectionPool;
    this.allowedTargets = options.allowedTargets;
    this.allowNonLoopbackTunnel = options.allowNonLoopbackTunnel ?? false;

    // 监听物理连接断开事件，级联销毁对应的端口转发监听
    if (typeof this.connectionPool.onDisconnect === "function") {
      this.unsubscribeDisconnect = this.connectionPool.onDisconnect((connId) => {
        this.handleConnectionDisconnected(connId);
      });
    }
  }

  /**
   * 建立新的 SSH 网络端口转发隧道（支持 local 正向、remote 反向与 socks5 动态代理）
   *
   * @param params 端口转发入参
   * @return 建立后的隧道元数据信息
   * @throws 触发安全拦截、物理连接不可达或端口冲突时抛出异常
   */
  public async openTunnel(params: SSHForwardPortParams): Promise<TunnelInfo> {
    const type = params.type || "local";
    const localHost = params.localHost || "127.0.0.1";
    const remoteHost = params.remoteHost || "127.0.0.1";
    const remotePort = params.remotePort || 0;

    // P0 加固：对称回环约束防 SSRF 与 Target Allowlist 远端白名单校验 (ADR-0019)
    validateTunnelEndpoints(
      { type, localHost, remoteHost, remotePort },
      {
        allowedTargets: this.allowedTargets,
        allowNonLoopbackTunnel: this.allowNonLoopbackTunnel,
      }
    );

    const conn =
      typeof this.connectionPool.ensureConnection === "function"
        ? await this.connectionPool.ensureConnection(params.connectionId)
        : this.connectionPool.getConnection(params.connectionId);

    if (!conn) {
      const lastErr =
        typeof this.connectionPool.getLastConnectionError === "function"
          ? this.connectionPool.getLastConnectionError()
          : null;
      const detail = lastErr ? `。最近一次建连失败原因: ${lastErr}` : "";
      throw new Error(`未找到可用的 SSH 连接 (${params.connectionId || "默认连接"})${detail}`);
    }

    const tunnelId = `tunnel_${this.idCounter++}_${Date.now()}`;
    const idleTimeoutSeconds = params.idleTimeoutSeconds ?? 300;

    const instance: ActiveTunnelInstance = {
      tunnelId,
      type,
      connectionId: conn.id,
      localHost,
      localPort: params.localPort ?? 0,
      remoteHost,
      remotePort,
      idleTimeoutSeconds,
      activeSockets: new Set(),
      bytesTransferred: 0,
      createdAt: new Date(),
      lastActiveAt: new Date(),
    };

    if (type === "remote") {
      // 模式 2：远程反向端口转发 (Remote Port Forwarding, -R)
      await new Promise<void>((resolve, reject) => {
        conn.client.forwardIn(remoteHost, remotePort, (err, bindPort) => {
          if (err) {
            return reject(
              new Error(`远程反向端口转发绑定失败 (${remoteHost}:${remotePort}): ${err.message}`)
            );
          }
          if (typeof bindPort === "number") {
            instance.remotePort = bindPort;
          }
          resolve();
        });
      });

      const onTcpConnection = (info: any, accept: () => any) => {
        if (info.destPort === instance.remotePort) {
          const stream = accept();
          const localSocket = net.connect(instance.localPort, instance.localHost, () => {
            localSocket.pipe(stream);
            stream.pipe(localSocket);
          });

          instance.activeSockets.add(localSocket);
          this.resetIdleTimer(instance);

          localSocket.on("data", (chunk) => {
            instance.bytesTransferred += chunk.length;
            instance.lastActiveAt = new Date();
            this.resetIdleTimer(instance);
          });

          stream.on("data", (chunk: Buffer) => {
            instance.bytesTransferred += chunk.length;
            instance.lastActiveAt = new Date();
            this.resetIdleTimer(instance);
          });

          const onDone = () => {
            instance.activeSockets.delete(localSocket);
            try {
              localSocket.destroy();
            } catch {}
            try {
              stream.close?.();
              stream.destroy?.();
            } catch {}
            this.resetIdleTimer(instance);
          };

          localSocket.on("close", onDone);
          localSocket.on("error", onDone);
          stream.on("close", onDone);
          stream.on("error", onDone);
        }
      };

      conn.client.on("tcp connection", onTcpConnection);
      instance.cleanup = () => {
        if (typeof conn.client.removeListener === "function") {
          conn.client.removeListener("tcp connection", onTcpConnection);
        }
        if (typeof conn.client.unforwardIn === "function") {
          conn.client.unforwardIn(remoteHost, instance.remotePort, () => {});
        }
      };
    } else if (type === "socks5") {
      // 模式 3：本地动态 SOCKS5 代理 (Dynamic SOCKS5 Proxy, -D) — 完整 TCP 粘包/分包缓冲与白名单守卫
      const server = net.createServer((socket) => {
        instance.activeSockets.add(socket);
        instance.lastActiveAt = new Date();
        this.resetIdleTimer(instance);

        let stage = 0; // 0: 握手协商, 1: 请求解析, 2: 已转交双工管道
        let recvBuf: Buffer = Buffer.alloc(0);

        const cleanupBeforePipe = () => {
          instance.activeSockets.delete(socket);
          this.resetIdleTimer(instance);
        };

        const onHandshakeData = (chunk: Buffer) => {
          if (stage === 2) {
            return;
          }

          // 防恶意客户端灌入超长握手垃圾数据耗尽内存（RFC 1928 单帧最大不超过 512 字节）
          if (recvBuf.length + chunk.length > 1024) {
            socket.destroy();
            return;
          }
          recvBuf = Buffer.concat([recvBuf, chunk]);

          if (stage === 0) {
            if (recvBuf.length < 2) {
              return;
            }
            if (recvBuf[0] !== 0x05) {
              socket.destroy();
              return;
            }
            const nmethods = recvBuf[1];
            const handshakeLen = 2 + nmethods;
            if (recvBuf.length < handshakeLen) {
              return;
            }
            // 消耗握手帧，保留可能粘包的后续请求字节
            recvBuf = recvBuf.subarray(handshakeLen);
            socket.write(Buffer.from([0x05, 0x00]));
            stage = 1;
            // 若客户端在同一 TCP 分片中顺带发了 CONNECT 请求，继续向下解析
            if (recvBuf.length === 0) {
              return;
            }
          }

          if (stage === 1) {
            if (recvBuf.length < 4) {
              return;
            }
            if (recvBuf[0] !== 0x05 || recvBuf[1] !== 0x01) {
              // 仅支持 CMD 0x01 (CONNECT)
              socket.write(Buffer.from([0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
              socket.destroy();
              return;
            }

            const atyp = recvBuf[3];
            let reqTotalLen = 0;
            let destHost = "";
            let destPort = 0;

            if (atyp === 0x01) {
              // IPv4: 4 header + 4 ip + 2 port = 10 字节
              reqTotalLen = 10;
              if (recvBuf.length < reqTotalLen) return;
              destHost = `${recvBuf[4]}.${recvBuf[5]}.${recvBuf[6]}.${recvBuf[7]}`;
              destPort = recvBuf.readUInt16BE(8);
            } else if (atyp === 0x03) {
              // 域名: 4 header + 1 len + N domain + 2 port
              if (recvBuf.length < 5) return;
              const domainLen = recvBuf[4];
              reqTotalLen = 7 + domainLen;
              if (recvBuf.length < reqTotalLen) return;
              destHost = recvBuf.subarray(5, 5 + domainLen).toString("utf-8");
              destPort = recvBuf.readUInt16BE(5 + domainLen);
            } else if (atyp === 0x04) {
              // IPv6: 4 header + 16 ipv6 + 2 port = 22 字节
              reqTotalLen = 22;
              if (recvBuf.length < reqTotalLen) return;
              destHost = formatIpv6Bytes(recvBuf.subarray(4, 20));
              destPort = recvBuf.readUInt16BE(20);
            } else {
              socket.write(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
              socket.destroy();
              return;
            }

            const trailingData = recvBuf.subarray(reqTotalLen);
            recvBuf = Buffer.alloc(0);

            // P0 加固：校验 SOCKS5 动态转发目标是否在 Target Allowlist 白名单内 (ADR-0019)
            try {
              validateSocks5Target(destHost, destPort, this.allowedTargets);
            } catch (allowErr) {
              process.stderr.write(
                `${allowErr instanceof Error ? allowErr.message : String(allowErr)}\n`
              );
              // RFC 1928 Reply 0x02: Connection not allowed by ruleset
              socket.write(Buffer.from([0x05, 0x02, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
              socket.destroy();
              return;
            }

            // 暂停接收直到远端直连流建立，避免早期粘包载荷丢失或乱序
            stage = 2;
            socket.removeListener("data", onHandshakeData);
            socket.pause();

            const srcIP = socket.remoteAddress || "127.0.0.1";
            const srcPort = socket.remotePort || 0;

            conn.client.forwardOut(srcIP, srcPort, destHost, destPort, (err, stream: any) => {
              if (err) {
                socket.write(Buffer.from([0x05, 0x01, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
                socket.destroy();
                return;
              }

              socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));

              if (trailingData.length > 0) {
                instance.bytesTransferred += trailingData.length;
                stream.write(trailingData);
              }

              socket.on("data", (dataChunk) => {
                instance.bytesTransferred += dataChunk.length;
                instance.lastActiveAt = new Date();
                this.resetIdleTimer(instance);
              });

              stream.on("data", (dataChunk: Buffer) => {
                instance.bytesTransferred += dataChunk.length;
                instance.lastActiveAt = new Date();
                this.resetIdleTimer(instance);
              });

              socket.pipe(stream);
              stream.pipe(socket);
              socket.resume();

              const onSocketDone = () => {
                instance.activeSockets.delete(socket);
                try {
                  socket.destroy();
                } catch {}
                try {
                  stream.close?.();
                  stream.destroy?.();
                } catch {}
                this.resetIdleTimer(instance);
              };

              socket.on("close", onSocketDone);
              socket.on("error", onSocketDone);
              stream.on("close", onSocketDone);
              stream.on("error", onSocketDone);
            });
          }
        };

        socket.on("data", onHandshakeData);
        socket.once("close", cleanupBeforePipe);
        socket.once("error", cleanupBeforePipe);
      });

      instance.server = server;

      await new Promise<void>((resolve, reject) => {
        server.listen(params.localPort ?? 0, localHost, () => {
          const address = server.address();
          if (address && typeof address === "object") {
            instance.localPort = address.port;
          }
          resolve();
        });
        server.on("error", (err) => {
          reject(
            new Error(
              `SOCKS5 本地代理监听启动失败 (${localHost}:${params.localPort ?? 0}): ${err.message}`
            )
          );
        });
      });
    } else {
      // 模式 1：本地正向端口转发 (Local Port Forwarding, -L)
      const server = net.createServer((socket) => {
        instance.activeSockets.add(socket);
        instance.lastActiveAt = new Date();
        this.resetIdleTimer(instance);

        const srcIP = socket.remoteAddress || "127.0.0.1";
        const srcPort = socket.remotePort || 0;

        conn.client.forwardOut(srcIP, srcPort, remoteHost, remotePort, (err, stream: any) => {
          if (err) {
            process.stderr.write(
              `[mcp-server-ssh] 隧道 ${tunnelId} 建立远端通道失败 (${remoteHost}:${remotePort}): ${err.message}\n`
            );
            instance.activeSockets.delete(socket);
            socket.destroy();
            return;
          }

          socket.on("data", (chunk) => {
            instance.bytesTransferred += chunk.length;
            instance.lastActiveAt = new Date();
            this.resetIdleTimer(instance);
          });

          stream.on("data", (chunk: Buffer) => {
            instance.bytesTransferred += chunk.length;
            instance.lastActiveAt = new Date();
            this.resetIdleTimer(instance);
          });

          socket.pipe(stream);
          stream.pipe(socket);

          const onSocketDone = () => {
            instance.activeSockets.delete(socket);
            try {
              socket.destroy();
            } catch {}
            try {
              stream.close?.();
              stream.destroy?.();
            } catch {}
            this.resetIdleTimer(instance);
          };

          socket.on("close", onSocketDone);
          socket.on("error", onSocketDone);
          stream.on("close", onSocketDone);
          stream.on("error", onSocketDone);
        });
      });

      instance.server = server;

      await new Promise<void>((resolve, reject) => {
        server.listen(params.localPort ?? 0, localHost, () => {
          const address = server.address();
          if (address && typeof address === "object") {
            instance.localPort = address.port;
          }
          resolve();
        });

        server.on("error", (err) => {
          reject(
            new Error(
              `本地隧道监听启动失败 (${localHost}:${params.localPort ?? 0}): ${err.message}`
            )
          );
        });
      });
    }

    this.tunnels.set(tunnelId, instance);
    this.resetIdleTimer(instance);

    return this.toTunnelInfo(instance);
  }

  /**
   * 关闭指定的端口转发隧道
   *
   * @param params 关闭参数
   * @return 关闭操作状态
   */
  public async closeTunnel(params: SSHTunnelCloseParams): Promise<{ tunnelId: string; closed: boolean }> {
    const instance = this.tunnels.get(params.tunnelId);
    if (!instance) {
      return { tunnelId: params.tunnelId, closed: false };
    }

    if (instance.idleTimer) {
      clearTimeout(instance.idleTimer);
    }

    if (instance.cleanup) {
      try {
        await instance.cleanup();
      } catch {}
    }

    for (const socket of instance.activeSockets) {
      try {
        socket.destroy();
      } catch {}
    }
    instance.activeSockets.clear();

    if (instance.server) {
      await new Promise<void>((resolve) => {
        instance.server!.close(() => resolve());
      });
    }

    this.tunnels.delete(params.tunnelId);
    return { tunnelId: params.tunnelId, closed: true };
  }

  /**
   * 列出当前所有活跃的端口转发隧道
   *
   * @return 活跃端口转发隧道列表（无活跃时返回空数组）
   */
  public listTunnels(): TunnelInfo[] {
    const list: TunnelInfo[] = [];
    for (const instance of this.tunnels.values()) {
      list.push(this.toTunnelInfo(instance));
    }
    return list;
  }

  /**
   * 优雅关闭并释放所有端口转发隧道并注销连接断开监听
   */
  public async closeAll(): Promise<void> {
    if (this.unsubscribeDisconnect) {
      this.unsubscribeDisconnect();
      this.unsubscribeDisconnect = undefined;
    }
    const keys = Array.from(this.tunnels.keys());
    for (const key of keys) {
      await this.closeTunnel({ tunnelId: key });
    }
  }

  /**
   * 重置空闲超时熔断定时器
   */
  private resetIdleTimer(instance: ActiveTunnelInstance): void {
    if (instance.idleTimer) {
      clearTimeout(instance.idleTimer);
      instance.idleTimer = undefined;
    }

    if (instance.idleTimeoutSeconds > 0) {
      instance.idleTimer = setTimeout(() => {
        if (instance.activeSockets.size === 0) {
          process.stderr.write(
            `[mcp-server-ssh] 隧道 ${instance.tunnelId} 已空闲超过 ${instance.idleTimeoutSeconds} 秒，自动熔断释放本地端口 ${instance.localPort}\n`
          );
          this.closeTunnel({ tunnelId: instance.tunnelId }).catch(() => {});
        }
      }, instance.idleTimeoutSeconds * 1000);
      if (typeof instance.idleTimer.unref === "function") {
        instance.idleTimer.unref();
      }
    }
  }

  /**
   * 处理底层物理 SSH 连接断开，级联释放关联的所有隧道
   */
  private handleConnectionDisconnected(connectionId: string): void {
    for (const [id, instance] of this.tunnels.entries()) {
      if (instance.connectionId === connectionId) {
        process.stderr.write(
          `[mcp-server-ssh] 检测到物理连接 ${connectionId} 已断开，正在级联释放隧道 ${id}\n`
        );
        this.closeTunnel({ tunnelId: id }).catch(() => {});
      }
    }
  }

  /**
   * 转换为领域模型 TunnelInfo
   */
  private toTunnelInfo(instance: ActiveTunnelInstance): TunnelInfo {
    return {
      tunnelId: instance.tunnelId,
      type: instance.type,
      localHost: instance.localHost,
      localPort: instance.localPort,
      remoteHost: instance.remoteHost,
      remotePort: instance.remotePort,
      connectionId: instance.connectionId,
      activeSockets: instance.activeSockets.size,
      bytesTransferred: instance.bytesTransferred,
      createdAt: instance.createdAt.toISOString(),
      lastActiveAt: instance.lastActiveAt.toISOString(),
      idleTimeoutSeconds: instance.idleTimeoutSeconds,
    };
  }
}
