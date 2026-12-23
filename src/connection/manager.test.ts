/**
 * SSH 连接池管理器单元测试
 *
 * @author Ateng
 * @since 2026-10-03
 */

import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { ConnectionPool } from "./manager.js";
import { ScopedConnectionPool } from "./scoped-pool.js";
import { HostKeyVerifier } from "../security/host-key-verifier.js";

/**
 * 模拟的 SSH2 客户端
 */
class MockSSH2Client extends EventEmitter {
  public end = vi.fn(() => {
    this.emit("close");
  });
  public connect = vi.fn(() => {
    // 异步触发 ready 事件
    setTimeout(() => {
      this.emit("ready");
    }, 10);
    return this;
  });
  public forwardOut = vi.fn((_srcIP, _srcPort, _destIP, _destPort, cb) => {
    const mockStream = new EventEmitter();
    cb(null, mockStream);
  });
}

describe("ConnectionPool 连接池管理器", () => {
  it("应当成功建立连接并将其记录在活跃连接表中", async () => {
    const pool = new ConnectionPool({
      clientFactory: () => new MockSSH2Client() as any,
    });

    const info = await pool.connect({
      host: "10.0.0.1",
      port: 22,
      username: "root",
      connectionId: "conn-1",
      setAsDefault: true,
    });

    expect(info.connectionId).toBe("conn-1");
    expect(info.host).toBe("10.0.0.1");
    expect(info.isDefault).toBe(true);

    const list = pool.listConnections();
    expect(list).toHaveLength(1);
    expect(list[0].connectionId).toBe("conn-1");
  });

  it("当未指定 connectionId 时应当能自动按序生成唯一标识符", async () => {
    const pool = new ConnectionPool({
      clientFactory: () => new MockSSH2Client() as any,
    });

    const info1 = await pool.connect({ host: "10.0.0.1", username: "root" });
    const info2 = await pool.connect({ host: "10.0.0.2", username: "root" });

    expect(info1.connectionId).toBe("conn_1");
    expect(info2.connectionId).toBe("conn_2");
    expect(pool.listConnections()).toHaveLength(2);
  });

  it("在未传入 connectionId 时，应当自动路由到当前默认连接", async () => {
    const pool = new ConnectionPool({
      clientFactory: () => new MockSSH2Client() as any,
    });

    await pool.connect({ host: "10.0.0.1", username: "root", connectionId: "c1", setAsDefault: false });
    await pool.connect({ host: "10.0.0.2", username: "root", connectionId: "c2", setAsDefault: true });

    const defaultConn = pool.getConnection();
    expect(defaultConn).toBeDefined();
    expect(defaultConn?.id).toBe("c2");

    const specificConn = pool.getConnection("c1");
    expect(specificConn?.id).toBe("c1");
  });

  it("关闭连接时应当正确释放资源并更新连接列表", async () => {
    const pool = new ConnectionPool({
      clientFactory: () => new MockSSH2Client() as any,
    });

    await pool.connect({ host: "10.0.0.1", username: "root", connectionId: "c1" });
    expect(pool.listConnections()).toHaveLength(1);

    const disconnected = await pool.disconnect("c1");
    expect(disconnected).toBe(true);
    expect(pool.listConnections()).toHaveLength(0);
    expect(pool.getConnection()).toBeUndefined();
  });

  it("应当支持传入结构化的 ProxyJumpOptions 对象穿透跳板机", async () => {
    const pool = new ConnectionPool({
      clientFactory: () => new MockSSH2Client() as any,
    });

    const info = await pool.connect({
      host: "10.0.1.50",
      username: "internal-user",
      proxyJump: {
        host: "bastion.example.com",
        port: 2222,
        username: "bastion-user",
        password: "bastion-password",
      },
    });

    expect(info.host).toBe("10.0.1.50");
    const managed = pool.getConnection(info.connectionId);
    expect(managed?.jumpClient).toBeDefined();
  });

  it("应当支持逗号分隔多跳链式 Jump Host 穿透并在断开时逆序清理全部跳板连接", async () => {
    const created: MockSSH2Client[] = [];
    const pool = new ConnectionPool({
      clientFactory: () => {
        const c = new MockSSH2Client();
        created.push(c);
        return c as any;
      },
    });

    const info = await pool.connect({
      host: "10.0.3.10",
      username: "app",
      proxyJump: "u1@jump1.internal:2201,u2@jump2.internal:2202",
    });

    // 2 个跳板机 + 1 个目标主机 = 3 次 Client 创建
    expect(created).toHaveLength(3);
    expect(created[0].forwardOut).toHaveBeenCalledWith("127.0.0.1", 0, "jump2.internal", 2202, expect.any(Function));
    expect(created[1].forwardOut).toHaveBeenCalledWith("127.0.0.1", 0, "10.0.3.10", 22, expect.any(Function));

    await pool.disconnect(info.connectionId);
    expect(created[0].end).toHaveBeenCalled();
    expect(created[1].end).toHaveBeenCalled();
    expect(created[2].end).toHaveBeenCalled();
  });

  it("Singleflight 并发建连去重：并发请求同一 connectionId 仅发起一次底层握手", async () => {
    let factoryCount = 0;
    const pool = new ConnectionPool({
      clientFactory: () => {
        factoryCount++;
        return new MockSSH2Client() as any;
      },
    });

    const [a, b, c] = await Promise.all([
      pool.connect({ host: "10.0.0.8", connectionId: "shared-id" }),
      pool.connect({ host: "10.0.0.8", connectionId: "shared-id" }),
      pool.connect({ host: "10.0.0.8", connectionId: "shared-id" }),
    ]);

    expect(factoryCount).toBe(1);
    expect(a.connectionId).toBe("shared-id");
    expect(b.connectionId).toBe("shared-id");
    expect(c.connectionId).toBe("shared-id");
  });

  it("意外断连的预建连支持操作前 Transparent Reconnect，但显式 ssh_disconnect 后永久清除不再复活", async () => {
    const clients: MockSSH2Client[] = [];
    const pool = new ConnectionPool({
      clientFactory: () => {
        const c = new MockSSH2Client();
        clients.push(c);
        return c as any;
      },
    });

    await pool.connect(
      { host: "10.0.0.9", username: "root", password: "secret", connectionId: "prod-main" },
      { reconnectable: true }
    );
    expect(clients).toHaveLength(1);

    // 模拟网络意外中断
    clients[0].emit("close");
    expect(pool.getConnection("prod-main")).toBeUndefined();

    // 操作前 ensureConnection 自动透明重连
    const restored = await pool.ensureConnection("prod-main");
    expect(restored).toBeDefined();
    expect(clients).toHaveLength(2);

    // 显式 disconnect 后彻底抹除凭据与重连资格
    await pool.disconnect("prod-main");
    expect(await pool.ensureConnection("prod-main")).toBeUndefined();
    expect(clients).toHaveLength(2);
  });

  it("达到 maxConnections 上限应拒绝新连接，且 bypassCooldown 仅允许显式绕过熔断冷却", async () => {
    let failMode = true;
    const pool = new ConnectionPool({
      maxConnections: 1,
      cooldownMs: 60_000,
      clientFactory: () => {
        const c = new MockSSH2Client();
        c.connect = vi.fn(() => {
          setTimeout(() => {
            if (failMode) {
              c.emit("error", new Error("ECONNREFUSED"));
            } else {
              c.emit("ready");
            }
          }, 5);
          return c;
        }) as any;
        return c as any;
      },
    });

    await expect(pool.connect({ host: "10.0.0.50", connectionId: "down-host" })).rejects.toThrow("ECONNREFUSED");
    failMode = false;
    // 默认处于冷却期被快速熔断
    await expect(pool.connect({ host: "10.0.0.50", connectionId: "down-host" })).rejects.toThrow(/熔断冷却期/);
    // 显式 bypassCooldown=true 允许立即探活恢复
    await expect(
      pool.connect({ host: "10.0.0.50", connectionId: "down-host", bypassCooldown: true })
    ).resolves.toMatchObject({ connectionId: "down-host" });

    // 已满 1 个连接上限，新建其他连接应被拒绝
    await expect(pool.connect({ host: "10.0.0.51", connectionId: "second-host" })).rejects.toThrow(/最大活跃连接数上限/);
  });

  it("strict 主机指纹校验拒绝时应向上透出精准中文安全异常", async () => {
    const verifier = new HostKeyVerifier({
      policy: "strict",
      knownHostsPath: "/nonexistent/known_hosts_never_exists",
    });

    const pool = new ConnectionPool({
      hostKeyVerifier: verifier,
      clientFactory: () => {
        const c = new MockSSH2Client();
        c.connect = vi.fn((cfg: any) => {
          setTimeout(() => {
            const ok = cfg.hostVerifier?.(Buffer.from([0, 0, 0, 11, ...Buffer.from("ssh-ed25519"), 1, 2, 3]));
            if (ok === false) {
              c.emit("error", new Error("Handshake failed: Host verification failed"));
            } else {
              c.emit("ready");
            }
          }, 5);
          return c;
        }) as any;
        return c as any;
      },
    });

    await expect(pool.connect({ host: "untrusted.internal" })).rejects.toThrow(/主机指纹校验失败/);
  });

  it("ScopedConnectionPool 应实现共享预建连与会话级默认路由/动态连接严格隔离 (ADR-0019)", async () => {
    const sharedPool = new ConnectionPool({
      clientFactory: () => new MockSSH2Client() as any,
    });
    await sharedPool.connect({ host: "10.0.0.1", connectionId: "shared-pre" }, { reconnectable: true });

    const sessionA = new ScopedConnectionPool({
      sharedPool,
      privatePoolOptions: { clientFactory: () => new MockSSH2Client() as any },
    });
    const sessionB = new ScopedConnectionPool({
      sharedPool,
      privatePoolOptions: { clientFactory: () => new MockSSH2Client() as any },
    });

    // 会话 A 动态建连并设为默认，绝不影响会话 B 的默认路由
    await sessionA.connect({ host: "10.0.0.2", connectionId: "dyn-a", setAsDefault: true });
    expect(sessionA.getConnection()?.id).toBe("dyn-a");
    expect(sessionB.getConnection()?.id).toBe("shared-pre");
    expect(sessionB.getConnection("dyn-a")).toBeUndefined();

    // 禁止单会话断开共享预建连
    await expect(sessionB.disconnect("shared-pre")).rejects.toThrow(/会话隔离保护/);

    // 会话 A 关闭仅销毁私有连接，共享预建连依然存活
    await sessionA.closeAll();
    expect(sharedPool.getConnection("shared-pre")).toBeDefined();
  });
});
