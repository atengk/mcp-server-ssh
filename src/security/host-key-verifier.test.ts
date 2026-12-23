/**
 * SSH 主机指纹校验器与原生 known_hosts 解析器单元测试 (ADR-0018)
 *
 * @author Ateng
 * @since 2026-12-23
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  extractSshKeyType,
  formatSshFingerprint,
  HostKeyVerifier,
} from "./host-key-verifier.js";

/**
 * 构造符合 RFC 4253 Wire Format 的模拟 SSH 公钥载荷
 */
function buildMockSshKey(keyType: string, seed: string): Buffer {
  const typeBuf = Buffer.from(keyType, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(typeBuf.length, 0);
  const bodyBuf = crypto.createHash("sha256").update(seed).digest();
  return Buffer.concat([lenBuf, typeBuf, bodyBuf]);
}

/**
 * 生成 OpenSSH HashKnownHosts 格式的 |1|salt|hash 主机名
 */
function buildHashedHostPattern(hostEntry: string): string {
  const salt = crypto.randomBytes(20);
  const hash = crypto.createHmac("sha1", salt).update(hostEntry).digest();
  return `|1|${salt.toString("base64")}|${hash.toString("base64")}`;
}

describe("HostKeyVerifier SSH 主机指纹校验器 (ADR-0018)", () => {
  let tmpDir: string;
  let knownHostsFile: string;
  const keyA = buildMockSshKey("ssh-ed25519", "server-a-v1");
  const keyAMitm = buildMockSshKey("ssh-ed25519", "server-a-mitm");

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-ssh-hk-"));
    knownHostsFile = path.join(tmpDir, "known_hosts");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("应当正确提取 SSH 公钥算法类型与 OpenSSH SHA256 指纹", () => {
    expect(extractSshKeyType(keyA)).toBe("ssh-ed25519");
    expect(formatSshFingerprint(keyA)).toMatch(/^SHA256:[A-Za-z0-9+/]+$/);
  });

  it("warn 默认策略：未知主机告警放行，且同进程内再次建连若指纹漂移则强制阻断", () => {
    const warnings: string[] = [];
    const verifier = new HostKeyVerifier({
      policy: "warn",
      knownHostsPath: knownHostsFile,
      warnWriter: (msg) => warnings.push(msg),
    });

    const first = verifier.verify("10.0.0.10", 22, keyA);
    expect(first.allowed).toBe(true);
    expect(warnings.some((w) => w.includes("未知 SSH 主机"))).toBe(true);

    // 同一指纹二次建连放行
    expect(verifier.verify("10.0.0.10", 22, keyA).allowed).toBe(true);

    // 同一主机下发不同公钥（疑似 MITM）必须强制阻断
    const mitm = verifier.verify("10.0.0.10", 22, keyAMitm);
    expect(mitm.allowed).toBe(false);
    expect(mitm.reason).toContain("MITM");

    // 同一主机在内存钉扎后突然切换算法（如 ed25519 -> ssh-rsa）同样必须强制阻断
    const keyRsaSwap = buildMockSshKey("ssh-rsa", "server-a-rsa-swap");
    const algoSwap = verifier.verify("10.0.0.10", 22, keyRsaSwap);
    expect(algoSwap.allowed).toBe(false);
    expect(algoSwap.reason).toContain("钉扎算法");
  });

  it("warn / strict / tofu 模式遇到 known_hosts 已记录主机指纹突变均必须强制阻断", () => {
    fs.writeFileSync(
      knownHostsFile,
      `prod.internal ssh-ed25519 ${keyA.toString("base64")}\n`,
      "utf-8"
    );

    for (const policy of ["warn", "strict", "tofu"] as const) {
      const verifier = new HostKeyVerifier({
        policy,
        knownHostsPath: knownHostsFile,
        warnWriter: () => {},
      });

      expect(verifier.verify("prod.internal", 22, keyA).allowed).toBe(true);
      const mismatch = verifier.verify("prod.internal", 22, keyAMitm);
      expect(mismatch.allowed).toBe(false);
      expect(mismatch.reason).toContain("不匹配");
    }
  });

  it("应当原生支持 OpenSSH 哈希主机名 (|1|salt|hash) 与非 22 端口 [host]:port 格式", () => {
    const hashed = buildHashedHostPattern("[192.168.10.20]:2222");
    fs.writeFileSync(
      knownHostsFile,
      `${hashed} ssh-ed25519 ${keyA.toString("base64")}\n`,
      "utf-8"
    );

    const verifier = new HostKeyVerifier({
      policy: "strict",
      knownHostsPath: knownHostsFile,
    });

    expect(verifier.verify("192.168.10.20", 2222, keyA).allowed).toBe(true);
    expect(verifier.verify("192.168.10.20", 2222, keyAMitm).allowed).toBe(false);
    // 端口不同应视为未知主机，在 strict 模式下被拒绝
    expect(verifier.verify("192.168.10.20", 22, keyA).allowed).toBe(false);
  });

  it("遇到 @revoked 撤销公钥标记必须一票否决拒绝连接", () => {
    fs.writeFileSync(
      knownHostsFile,
      `@revoked prod.internal ssh-ed25519 ${keyA.toString("base64")}\n`,
      "utf-8"
    );

    const verifier = new HostKeyVerifier({
      policy: "warn",
      knownHostsPath: knownHostsFile,
      warnWriter: () => {},
    });

    const res = verifier.verify("prod.internal", 22, keyA);
    expect(res.allowed).toBe(false);
    expect(res.reason).toContain("@revoked");
  });

  it("tofu 策略应当首次信任并持久化写入 known_hosts，后续新实例也能拦截突变", () => {
    const verifier1 = new HostKeyVerifier({
      policy: "tofu",
      knownHostsPath: knownHostsFile,
      warnWriter: () => {},
    });

    expect(verifier1.verify("new-host.local", 2200, keyA).allowed).toBe(true);
    const saved = fs.readFileSync(knownHostsFile, "utf-8");
    expect(saved).toContain("[new-host.local]:2200 ssh-ed25519");

    const verifier2 = new HostKeyVerifier({
      policy: "strict",
      knownHostsPath: knownHostsFile,
    });
    expect(verifier2.verify("new-host.local", 2200, keyA).allowed).toBe(true);
    expect(verifier2.verify("new-host.local", 2200, keyAMitm).allowed).toBe(false);
  });

  it("strict 策略拒绝未知主机，off 策略完全跳过校验", () => {
    const strictVerifier = new HostKeyVerifier({
      policy: "strict",
      knownHostsPath: knownHostsFile,
    });
    expect(strictVerifier.verify("unknown.host", 22, keyA).allowed).toBe(false);

    const offVerifier = new HostKeyVerifier({
      policy: "off",
      knownHostsPath: knownHostsFile,
    });
    expect(offVerifier.verify("unknown.host", 22, keyA).allowed).toBe(true);
    expect(offVerifier.createSsh2Verifier("unknown.host", 22)).toBeUndefined();
  });
});
