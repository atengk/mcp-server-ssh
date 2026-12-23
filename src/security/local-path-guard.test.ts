/**
 * 本地路径沙箱与防 Tar Slip 路径越界守卫单元测试 (ADR-0019)
 *
 * @author Ateng
 * @since 2026-12-23
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertLocalPathAllowed,
  assertSafeTarExtractPath,
} from "./local-path-guard.js";

describe("Local Path Sandbox 与 Tar Slip 防护 (ADR-0019)", () => {
  let tmpDir: string;
  let allowedDir: string;
  let outsideDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-ssh-lpg-"));
    allowedDir = path.join(tmpDir, "workspace");
    outsideDir = path.join(tmpDir, "outside");
    fs.mkdirSync(allowedDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("网络模式下未配置 MCP_SSH_LOCAL_ROOTS 应当 Fail-Closed 阻断宿主机文件读写", () => {
    expect(() =>
      assertLocalPathAllowed(
        path.join(allowedDir, "a.txt"),
        { isNetworkTransport: true },
        "read"
      )
    ).toThrow(/MCP_SSH_LOCAL_ROOTS/);
  });

  it("stdio 模式未配置白名单时保持向后兼容放行", () => {
    const target = path.join(outsideDir, "demo.txt");
    expect(assertLocalPathAllowed(target, { isNetworkTransport: false }, "read")).toBe(
      path.resolve(target)
    );
  });

  it("配置白名单后仅允许访问根目录内路径，阻断同前缀目录越界与 .. 逃逸", () => {
    const okFile = path.join(allowedDir, "sub", "app.log");
    expect(() =>
      assertLocalPathAllowed(okFile, { allowedRoots: [allowedDir], isNetworkTransport: true }, "write")
    ).not.toThrow();

    // 越界路径
    const escapeFile = path.join(allowedDir, "..", "outside", "secret.key");
    expect(() =>
      assertLocalPathAllowed(escapeFile, { allowedRoots: [allowedDir] }, "read")
    ).toThrow(/超出本地路径沙箱/);

    // 前缀碰撞攻击 (workspace-evil vs workspace)
    const evilPrefixDir = path.join(tmpDir, "workspace-evil");
    fs.mkdirSync(evilPrefixDir, { recursive: true });
    expect(() =>
      assertLocalPathAllowed(path.join(evilPrefixDir, "x.txt"), { allowedRoots: [allowedDir] }, "read")
    ).toThrow(/超出本地路径沙箱/);
  });

  it("assertSafeTarExtractPath 应当彻底阻断 Tar Slip 绝对路径、.. 越界、盘符与空字节攻击", () => {
    expect(assertSafeTarExtractPath(allowedDir, "src/index.ts")).toContain(path.join("src", "index.ts"));

    expect(() => assertSafeTarExtractPath(allowedDir, "../../.ssh/authorized_keys")).toThrow(/Tar Slip/);
    expect(() => assertSafeTarExtractPath(allowedDir, "/etc/passwd")).toThrow(/Tar Slip/);
    expect(() => assertSafeTarExtractPath(allowedDir, "C:\\Windows\\win.ini")).toThrow(/Tar Slip/);
    expect(() => assertSafeTarExtractPath(allowedDir, "a\0b.txt")).toThrow(/Tar Slip/);
  });
});
