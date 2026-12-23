/**
 * SSH 配置文件解析器单元测试
 *
 * @author Ateng
 * @since 2026-10-03
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SSHConfigParser } from "./config-parser.js";

const sampleConfig = `
Host prod-api
  HostName 10.0.1.10
  User deploy
  Port 2222
  IdentityFile ~/.ssh/id_rsa_prod
  ProxyJump bastion-jump

Host bastion-jump
  HostName 203.0.113.5
  User bastion
  IdentityFile ~/.ssh/id_rsa_bastion

Host *
  Port 22
  ServerAliveInterval 60
`;

describe("SSHConfigParser 配置文件解析器", () => {
  it("应当从配置文本中列出所有明确命名的 Host 别名（忽略通配符 *）", () => {
    const parser = new SSHConfigParser(sampleConfig);
    const hosts = parser.listHosts();
    expect(hosts).toHaveLength(2);
    expect(hosts.map((h) => h.alias)).toEqual(["prod-api", "bastion-jump"]);
  });

  it("应当正确解析特定 Host 别名的合并属性与通配符默认值", () => {
    const parser = new SSHConfigParser(sampleConfig);
    const resolved = parser.resolveHost("prod-api");
    expect(resolved).not.toBeNull();
    expect(resolved?.host).toBe("10.0.1.10");
    expect(resolved?.username).toBe("deploy");
    expect(resolved?.port).toBe(2222);
    expect(resolved?.proxyJump).toBe("bastion-jump");
    expect(resolved?.privateKey).toContain("id_rsa_prod");
  });

  it("应当正确解析未显式指定端口的主机并使用通配符默认端口", () => {
    const parser = new SSHConfigParser(sampleConfig);
    const resolved = parser.resolveHost("bastion-jump");
    expect(resolved).not.toBeNull();
    expect(resolved?.host).toBe("203.0.113.5");
    expect(resolved?.username).toBe("bastion");
    expect(resolved?.port).toBe(22);
  });

  it("对不存在的别名应当返回 null", () => {
    const parser = new SSHConfigParser(sampleConfig);
    const resolved = parser.resolveHost("non-existent-server");
    expect(resolved).toBeNull();
  });

  it("应当支持同行多别名声明 (Host web-1 web-2) 与忽略通配别名", () => {
    const parser = new SSHConfigParser(`
Host web-1 web-2 web-*
  User ops
  Port 2200

Host web-1
  HostName 10.0.1.1

Host web-2
  HostName 10.0.1.2
`);
    const hosts = parser.listHosts();
    expect(hosts.map((h) => h.alias)).toEqual(["web-1", "web-2"]);
    expect(parser.resolveHost("web-1")?.host).toBe("10.0.1.1");
    expect(parser.resolveHost("web-1")?.port).toBe(2200);
    expect(parser.resolveHost("web-2")?.host).toBe("10.0.1.2");
  });

  it("应当支持 Include 递归展开、防环保护与基于 mtime 的自动热加载", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-ssh-cfg-"));
    const confDir = path.join(tmpDir, "config.d");
    fs.mkdirSync(confDir, { recursive: true });

    const mainConfig = path.join(tmpDir, "config");
    const subA = path.join(confDir, "a.conf");

    // 故意制造循环 Include 检验防环机制
    fs.writeFileSync(mainConfig, "Include config.d/*.conf\nHost main-node\n  HostName 10.1.0.1\n", "utf-8");
    fs.writeFileSync(subA, `Include ${mainConfig}\nHost edge-a\n  HostName 10.1.0.2\n  User ubuntu\n`, "utf-8");

    const parser = new SSHConfigParser({ filePath: mainConfig });
    expect(parser.listHosts().map((h) => h.alias)).toEqual(["edge-a", "main-node"]);
    expect(parser.resolveHost("edge-a")?.host).toBe("10.1.0.2");

    // 修改配置文件并推进 mtime 触发热加载
    fs.writeFileSync(
      subA,
      "Host edge-a\n  HostName 10.1.0.99\nHost edge-b\n  HostName 10.1.0.100\n",
      "utf-8"
    );
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(subA, future, future);

    expect(parser.resolveHost("edge-a")?.host).toBe("10.1.0.99");
    expect(parser.resolveHost("edge-b")?.host).toBe("10.1.0.100");

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
