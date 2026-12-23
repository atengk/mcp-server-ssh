/**
 * SSH 端口转发隧道服务单元测试
 *
 * @author Ateng
 * @since 2026-10-14
 */

import net from "node:net";
import { describe, expect, it, vi } from "vitest";
import { formatIpv6Bytes, TunnelService } from "./tunnel-service.js";
import type { ConnectionPool } from "../connection/pool.js";

describe("TunnelService 端口转发服务", () => {
  it("应成功开启隧道并支持列出与关闭", async () => {
    let disconnectCallback: ((connId: string) => void) | undefined;
    const mockClient = {
      forwardOut: vi.fn((_sIP, _sPort, _rHost, _rPort, cb) => {
        cb(null, {
          pipe: vi.fn().mockReturnThis(),
          on: vi.fn(),
        });
      }),
    };

    const mockPool = {
      getConnection: vi.fn().mockReturnValue({
        id: "conn_1",
        client: mockClient,
      }),
      getLastConnectionError: vi.fn().mockReturnValue(null),
      onDisconnect: vi.fn((cb) => {
        disconnectCallback = cb;
        return () => {};
      }),
    } as unknown as ConnectionPool;

    const tunnelService = new TunnelService({ connectionPool: mockPool });

    // 1. 开启隧道
    const info = await tunnelService.openTunnel({
      remoteHost: "10.0.0.5",
      remotePort: 3306,
      localPort: 0,
      idleTimeoutSeconds: 60,
    });

    expect(info.tunnelId).toMatch(/^tunnel_/);
    expect(info.localPort).toBeGreaterThan(0);
    expect(info.remoteHost).toBe("10.0.0.5");
    expect(info.remotePort).toBe(3306);
    expect(info.connectionId).toBe("conn_1");

    // 2. 列出隧道
    const list = tunnelService.listTunnels();
    expect(list.length).toBe(1);
    expect(list[0].tunnelId).toBe(info.tunnelId);

    // 3. 关闭隧道
    const closeRes = await tunnelService.closeTunnel({ tunnelId: info.tunnelId });
    expect(closeRes.closed).toBe(true);

    expect(tunnelService.listTunnels().length).toBe(0);
  });

  it("当物理连接断开时应级联销毁关联的隧道", async () => {
    let disconnectCallback: ((connId: string) => void) | undefined;
    const mockPool = {
      getConnection: vi.fn().mockReturnValue({
        id: "conn_victim",
        client: { forwardOut: vi.fn() },
      }),
      getLastConnectionError: vi.fn().mockReturnValue(null),
      onDisconnect: vi.fn((cb) => {
        disconnectCallback = cb;
        return () => {};
      }),
    } as unknown as ConnectionPool;

    const tunnelService = new TunnelService({ connectionPool: mockPool });

    const info = await tunnelService.openTunnel({
      remoteHost: "127.0.0.1",
      remotePort: 6379,
      localPort: 0,
      connectionId: "conn_victim",
    });

    expect(tunnelService.listTunnels().length).toBe(1);

    // 触发断开回调
    disconnectCallback!("conn_victim");

    // 稍等异步关闭
    await new Promise((r) => setTimeout(r, 50));
    expect(tunnelService.listTunnels().length).toBe(0);
  });

  it("当设置了 idleTimeoutSeconds 且超时无连接时应当自动熔断销毁隧道", async () => {
    const mockPool = {
      getConnection: vi.fn().mockReturnValue({
        id: "conn_idle",
        client: { forwardOut: vi.fn() },
      }),
      getLastConnectionError: vi.fn().mockReturnValue(null),
      onDisconnect: vi.fn(() => () => {}),
    } as unknown as ConnectionPool;

    const tunnelService = new TunnelService({ connectionPool: mockPool });

    const info = await tunnelService.openTunnel({
      remoteHost: "127.0.0.1",
      remotePort: 8080,
      localPort: 0,
      idleTimeoutSeconds: 1, // 1 秒空闲超时
    });

    expect(tunnelService.listTunnels().length).toBe(1);

    // 等待超过 1 秒触发熔断定时器
    await new Promise((r) => setTimeout(r, 1200));

    expect(tunnelService.listTunnels().length).toBe(0);
  });

  it("应成功开启远程反向端口转发 (type: remote)", async () => {
    let unforwardCalled = false;
    const mockClient = {
      forwardIn: vi.fn((_rHost, _rPort, cb) => {
        cb(null, 9090); // 远程实际绑定的端口
      }),
      unforwardIn: vi.fn((_rHost, _rPort, cb) => {
        unforwardCalled = true;
        if (cb) cb(null);
      }),
      on: vi.fn(),
      removeListener: vi.fn(),
    };

    const mockPool = {
      getConnection: vi.fn().mockReturnValue({
        id: "conn_remote_fwd",
        client: mockClient,
      }),
      onDisconnect: vi.fn(() => () => {}),
    } as unknown as ConnectionPool;

    const tunnelService = new TunnelService({
      connectionPool: mockPool,
      allowNonLoopbackTunnel: true,
    });
    const info = await tunnelService.openTunnel({
      type: "remote",
      remoteHost: "0.0.0.0",
      remotePort: 9090,
      localHost: "127.0.0.1",
      localPort: 3000,
    });

    expect(info.type).toBe("remote");
    expect(info.remotePort).toBe(9090);
    expect(mockClient.forwardIn).toHaveBeenCalled();

    // 关闭反向隧道
    await tunnelService.closeTunnel({ tunnelId: info.tunnelId });
    expect(unforwardCalled).toBe(true);
  });

  it("应成功开启本地动态 SOCKS5 代理 (type: socks5) 并支持握手", async () => {
    const mockClient = {
      forwardOut: vi.fn((_sIP, _sPort, _dHost, _dPort, cb) => {
        cb(null, {
          pipe: vi.fn().mockReturnThis(),
          on: vi.fn(),
        });
      }),
    };

    const mockPool = {
      getConnection: vi.fn().mockReturnValue({
        id: "conn_socks5",
        client: mockClient,
      }),
      onDisconnect: vi.fn(() => () => {}),
    } as unknown as ConnectionPool;

    const tunnelService = new TunnelService({ connectionPool: mockPool });
    const info = await tunnelService.openTunnel({
      type: "socks5",
      localPort: 0,
    });

    expect(info.type).toBe("socks5");
    expect(info.localPort).toBeGreaterThan(0);

    // 通过 net 客户端连接该 SOCKS5 端口并发送握手包 [0x05, 0x01, 0x00]
    const client = net.connect(info.localPort, "127.0.0.1");
    const handshakeResponse = await new Promise<Buffer>((resolve) => {
      client.on("connect", () => {
        client.write(Buffer.from([0x05, 0x01, 0x00]));
      });
      client.on("data", (chunk) => {
        resolve(chunk);
        client.destroy();
      });
    });

    // SOCKS5 协议无认证响应: [0x05, 0x00]
    expect(handshakeResponse[0]).toBe(0x05);
    expect(handshakeResponse[1]).toBe(0x00);

    await tunnelService.closeTunnel({ tunnelId: info.tunnelId });
  });

  it("默认应当阻断非回环 localHost / remoteHost 隧道暴露与 -R SSRF，并校验 Target Allowlist", async () => {
    const mockPool = {
      getConnection: vi.fn().mockReturnValue({
        id: "conn_sec",
        client: { forwardOut: vi.fn(), forwardIn: vi.fn() },
      }),
      onDisconnect: vi.fn(() => () => {}),
    } as unknown as ConnectionPool;

    const tunnelService = new TunnelService({
      connectionPool: mockPool,
      allowedTargets: ["10.0.1.0/24"],
      allowNonLoopbackTunnel: false,
    });

    // -L 绑定 0.0.0.0 阻断
    await expect(
      tunnelService.openTunnel({
        type: "local",
        localHost: "0.0.0.0",
        remoteHost: "10.0.1.5",
        remotePort: 3306,
      })
    ).rejects.toThrow(/回环地址/);

    // -R 反向 SSRF 指向云元数据 IP 阻断
    await expect(
      tunnelService.openTunnel({
        type: "remote",
        localHost: "169.254.169.254",
        localPort: 80,
        remoteHost: "127.0.0.1",
        remotePort: 9000,
      })
    ).rejects.toThrow(/回环地址/);

    // -L 远端目标超出 Target Allowlist 阻断
    await expect(
      tunnelService.openTunnel({
        type: "local",
        localHost: "127.0.0.1",
        remoteHost: "192.168.99.99",
        remotePort: 6379,
      })
    ).rejects.toThrow(/目标白名单/);
  });

  it("SOCKS5 应当正确处理 TCP 分包握手、格式化 IPv6 并按 Target Allowlist 拦截非法动态目标 (0x02)", async () => {
    expect(formatIpv6Bytes(Buffer.from("20010db8000000000000000000000001", "hex"))).toBe(
      "2001:db8:0:0:0:0:0:1"
    );

    const mockClient = {
      forwardOut: vi.fn(),
    };
    const mockPool = {
      getConnection: vi.fn().mockReturnValue({
        id: "conn_socks_sec",
        client: mockClient,
      }),
      onDisconnect: vi.fn(() => () => {}),
    } as unknown as ConnectionPool;

    const tunnelService = new TunnelService({
      connectionPool: mockPool,
      allowedTargets: ["10.0.1.0/24"],
    });
    const info = await tunnelService.openTunnel({ type: "socks5", localPort: 0 });

    const client = net.connect(info.localPort, "127.0.0.1");
    const replies: Buffer[] = [];

    await new Promise<void>((resolve) => {
      let step = 0;
      client.on("connect", () => {
        // 故意拆分 TCP 分片发送握手包
        client.write(Buffer.from([0x05]));
        setTimeout(() => client.write(Buffer.from([0x01, 0x00])), 15);
      });
      client.on("data", (chunk) => {
        replies.push(chunk);
        if (step === 0) {
          step = 1;
          // 请求连接白名单外 IPv4: 192.168.1.50:80（分两片发送）
          const req = Buffer.from([0x05, 0x01, 0x00, 0x01, 192, 168, 1, 50, 0x00, 0x50]);
          client.write(req.subarray(0, 5));
          setTimeout(() => client.write(req.subarray(5)), 15);
        } else {
          client.destroy();
          resolve();
        }
      });
    });

    expect(replies[0][0]).toBe(0x05);
    expect(replies[0][1]).toBe(0x00);
    // 被规则拒绝时返回 RFC 1928 0x02 (Connection not allowed by ruleset)
    expect(replies[1][0]).toBe(0x05);
    expect(replies[1][1]).toBe(0x02);
    expect(mockClient.forwardOut).not.toHaveBeenCalled();

    await tunnelService.closeTunnel({ tunnelId: info.tunnelId });
  });
});

