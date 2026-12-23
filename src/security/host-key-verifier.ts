/**
 * SSH 服务器公钥指纹校验器与原生 known_hosts 解析引擎 (ADR-0018)
 *
 * 完整支持 OpenSSH 明文主机名、非标端口 [host]:port、通配符、否定模式、
 * HMAC-SHA1 哈希主机名 (|1|salt|hash)、@revoked 撤销标记以及多算法指纹比对。
 *
 * @author Ateng
 * @since 2026-12-23
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * SSH 主机指纹校验策略枚举 (ADR-0018)
 */
export type HostKeyPolicy = "strict" | "tofu" | "warn" | "off";

/**
 * 主机指纹校验器初始化选项
 */
export interface HostKeyVerifierOptions {
  /** 服务端强制策略（绝不允许由工具入参覆盖） */
  policy: HostKeyPolicy;
  /** 自定义 known_hosts 物理文件路径，默认 ~/.ssh/known_hosts */
  knownHostsPath?: string;
  /** 可选告警输出回调，默认写入 process.stderr */
  warnWriter?: (message: string) => void;
}

/**
 * 解析后的单条 known_hosts 记录
 */
interface KnownHostEntry {
  marker?: "@cert-authority" | "@revoked";
  patterns: string[];
  keyType: string;
  keyBlob: Buffer;
}

/**
 * 单次主机指纹校验结果
 */
export interface HostKeyVerifyResult {
  allowed: boolean;
  reason?: string;
  fingerprint: string;
  keyType: string;
}

/**
 * 从 SSH 公钥 Wire Buffer 头部解析算法类型标识（RFC 4253）
 *
 * @param keyBuf SSH 原始公钥二进制载荷
 * @return 算法名（如 ssh-ed25519），无法解析时返回 "unknown"
 */
export function extractSshKeyType(keyBuf: Buffer): string {
  if (keyBuf.length < 4) {
    return "unknown";
  }
  const typeLen = keyBuf.readUInt32BE(0);
  if (typeLen <= 0 || typeLen > 128 || 4 + typeLen > keyBuf.length) {
    return "unknown";
  }
  return keyBuf.subarray(4, 4 + typeLen).toString("ascii");
}

/**
 * 计算与 OpenSSH `ssh-keygen -lf` 完全一致的 SHA256 指纹字符串
 *
 * @param keyBuf SSH 原始公钥二进制载荷
 * @return 格式如 "SHA256:xxxx" 的标准指纹
 */
export function formatSshFingerprint(keyBuf: Buffer): string {
  const digest = crypto
    .createHash("sha256")
    .update(keyBuf)
    .digest("base64")
    .replace(/=+$/, "");
  return `SHA256:${digest}`;
}

/**
 * 生成 OpenSSH known_hosts 标准主机标识（默认 22 端口用 host，非 22 端口用 [host]:port）
 */
export function formatKnownHostTarget(host: string, port: number): string {
  const normalizedHost = host.trim().toLowerCase();
  if (port === 22) {
    return normalizedHost;
  }
  return `[${normalizedHost}]:${port}`;
}

/**
 * 匹配单条 OpenSSH 主机模式（支持通配符与 |1|salt|hash HMAC-SHA1 哈希主机名）
 */
function matchHostPattern(pattern: string, target: string): boolean {
  const trimmed = pattern.trim();
  if (!trimmed) {
    return false;
  }

  // OpenSSH HashKnownHosts 格式: |1|<base64-salt>|<base64-hmac-sha1>
  if (trimmed.startsWith("|1|")) {
    const parts = trimmed.split("|");
    if (parts.length !== 4 || !parts[2] || !parts[3]) {
      return false;
    }
    try {
      const salt = Buffer.from(parts[2], "base64");
      const expectedHash = Buffer.from(parts[3], "base64");
      const actualHash = crypto.createHmac("sha1", salt).update(target).digest();
      if (actualHash.length !== expectedHash.length) {
        return false;
      }
      return crypto.timingSafeEqual(actualHash, expectedHash);
    } catch {
      return false;
    }
  }

  const lowerPattern = trimmed.toLowerCase();
  const lowerTarget = target.toLowerCase();

  if (!lowerPattern.includes("*") && !lowerPattern.includes("?")) {
    return lowerPattern === lowerTarget;
  }

  const escaped = lowerPattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`).test(lowerTarget);
}

/**
 * 判断候选主机标识是否命中某条 known_hosts 记录的主机模式列表（含 ! 否定模式）
 */
function matchesKnownHostEntry(entry: KnownHostEntry, candidates: string[]): boolean {
  for (const candidate of candidates) {
    let matched = false;
    let negated = false;
    for (const rawPattern of entry.patterns) {
      if (rawPattern.startsWith("!")) {
        if (matchHostPattern(rawPattern.slice(1), candidate)) {
          negated = true;
          break;
        }
      } else if (matchHostPattern(rawPattern, candidate)) {
        matched = true;
      }
    }
    if (matched && !negated) {
      return true;
    }
  }
  return false;
}

/**
 * 解析 OpenSSH known_hosts 文本内容
 *
 * @param content known_hosts 文件原文
 * @return 解析后的有效记录数组
 */
export function parseKnownHostsContent(content: string): KnownHostEntry[] {
  const entries: KnownHostEntry[] = [];
  const lines = content.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }

    const tokens = line.split(/\s+/);
    let idx = 0;
    let marker: "@cert-authority" | "@revoked" | undefined;

    if (tokens[0] === "@cert-authority" || tokens[0] === "@revoked") {
      marker = tokens[0];
      idx = 1;
    }

    if (tokens.length - idx < 3) {
      continue;
    }

    const hostField = tokens[idx];
    const keyType = tokens[idx + 1];
    const keyBase64 = tokens[idx + 2];

    if (!hostField || !keyType || !keyBase64) {
      continue;
    }

    try {
      const keyBlob = Buffer.from(keyBase64, "base64");
      if (keyBlob.length === 0) {
        continue;
      }
      entries.push({
        marker,
        patterns: hostField.split(",").filter(Boolean),
        keyType,
        keyBlob,
      });
    } catch {
      // 忽略损坏的 Base64 公钥行
    }
  }

  return entries;
}

/**
 * SSH 服务器主机指纹校验器
 *
 * 维护文件级 known_hosts 读取、TOFU 持久化追加以及只读环境进程内存钉扎（Memory Pin）
 */
export class HostKeyVerifier {
  private readonly policy: HostKeyPolicy;
  private readonly knownHostsPath: string;
  private readonly warnWriter: (message: string) => void;
  /** 进程内内存钉扎表（用于 tofu 只读降级或单进程内防漂移）: targetKey -> Map<keyType, Buffer> */
  private readonly memoryPins = new Map<string, Map<string, Buffer>>();

  public constructor(options: HostKeyVerifierOptions) {
    this.policy = options.policy;
    this.knownHostsPath =
      options.knownHostsPath || path.join(os.homedir(), ".ssh", "known_hosts");
    this.warnWriter =
      options.warnWriter ?? ((msg: string) => process.stderr.write(msg));
  }

  /**
   * 获取当前激活的校验策略
   */
  public getPolicy(): HostKeyPolicy {
    return this.policy;
  }

  /**
   * 获取当前绑定的 known_hosts 路径
   */
  public getKnownHostsPath(): string {
    return this.knownHostsPath;
  }

  /**
   * 校验目标主机在 SSH 握手阶段下发的公钥 Buffer
   *
   * @param host 目标主机名或 IP
   * @param port 目标 SSH 端口
   * @param keyInput 服务端下发的公钥 Buffer 或字符串
   * @return 校验判定结果
   */
  public verify(host: string, port: number, keyInput: Buffer | string): HostKeyVerifyResult {
    const keyBuf = Buffer.isBuffer(keyInput) ? keyInput : Buffer.from(keyInput);
    const keyType = extractSshKeyType(keyBuf);
    const fingerprint = formatSshFingerprint(keyBuf);

    if (this.policy === "off") {
      return { allowed: true, fingerprint, keyType };
    }

    const formattedTarget = formatKnownHostTarget(host, port);
    const candidates =
      port === 22
        ? [formattedTarget, `[${host.trim().toLowerCase()}]:22`]
        : [formattedTarget];

    // 1. 检查当前进程内存钉扎表（防同进程内二次建连遭遇指纹漂移）
    const pinnedByType = this.memoryPins.get(formattedTarget);
    if (pinnedByType && pinnedByType.size > 0) {
      const exactPinned = pinnedByType.get(keyType);
      if (exactPinned) {
        if (exactPinned.length === keyBuf.length && crypto.timingSafeEqual(exactPinned, keyBuf)) {
          return { allowed: true, fingerprint, keyType };
        }
        return {
          allowed: false,
          fingerprint,
          keyType,
          reason: `[mcp-server-ssh] 主机指纹校验失败 (MITM 风险拦截): ${formattedTarget} 的 ${keyType} 公钥指纹 (${fingerprint}) 与本进程已钉扎指纹不匹配`,
        };
      }
      // 主机已有其他算法钉扎记录但本次算法不匹配且未命中文件记录，继续校验 known_hosts
    }

    // 2. 读取并解析 known_hosts 文件
    let entries: KnownHostEntry[] = [];
    let fileReadable = false;
    if (fs.existsSync(this.knownHostsPath)) {
      try {
        const content = fs.readFileSync(this.knownHostsPath, "utf-8");
        entries = parseKnownHostsContent(content);
        fileReadable = true;
      } catch (err) {
        if (this.policy === "strict") {
          return {
            allowed: false,
            fingerprint,
            keyType,
            reason: `[mcp-server-ssh] 主机指纹校验失败 (strict 模式): 无法读取 known_hosts 文件 (${this.knownHostsPath}): ${
              err instanceof Error ? err.message : String(err)
            }`,
          };
        }
      }
    } else if (this.policy === "strict") {
      return {
        allowed: false,
        fingerprint,
        keyType,
        reason: `[mcp-server-ssh] 主机指纹校验失败 (strict 模式): known_hosts 文件不存在 (${this.knownHostsPath})，拒绝连接未知主机 ${formattedTarget} (${keyType} ${fingerprint})`,
      };
    }

    const matchingHostEntries = entries.filter((entry) =>
      matchesKnownHostEntry(entry, candidates)
    );

    // 3. 撤销列表 (@revoked) 一票否决
    for (const entry of matchingHostEntries) {
      if (
        entry.marker === "@revoked" &&
        entry.keyBlob.length === keyBuf.length &&
        crypto.timingSafeEqual(entry.keyBlob, keyBuf)
      ) {
        return {
          allowed: false,
          fingerprint,
          keyType,
          reason: `[mcp-server-ssh] 主机指纹校验失败: ${formattedTarget} 使用的公钥 (${keyType} ${fingerprint}) 已被 known_hosts 标记为 @revoked`,
        };
      }
    }

    // 4. 筛选该主机在 known_hosts 中的常规公钥记录
    const normalHostEntries = matchingHostEntries.filter((entry) => !entry.marker);
    if (normalHostEntries.length > 0) {
      for (const entry of normalHostEntries) {
        if (
          entry.keyBlob.length === keyBuf.length &&
          crypto.timingSafeEqual(entry.keyBlob, keyBuf)
        ) {
          return { allowed: true, fingerprint, keyType };
        }
      }

      // 已知主机但指纹完全不匹配：所有非 off 模式（strict / tofu / warn）均强制阻断！
      const knownTypes = Array.from(new Set(normalHostEntries.map((e) => e.keyType))).join(", ");
      return {
        allowed: false,
        fingerprint,
        keyType,
        reason: `[mcp-server-ssh] 主机指纹校验失败 (疑似 MITM 攻击拦截): 目标主机 ${formattedTarget} 已存在于 known_hosts (${knownTypes})，但远端下发的公钥指纹 (${keyType} ${fingerprint}) 不匹配！请核实主机重装或网络劫持风险后再更新 ${this.knownHostsPath}`,
      };
    }

    // 5. 若无 known_hosts 记录但当前进程已存在该主机的其他算法内存钉扎，同样视为指纹/算法异常突变强阻断
    if (pinnedByType && pinnedByType.size > 0) {
      const pinnedTypes = Array.from(pinnedByType.keys()).join(", ");
      return {
        allowed: false,
        fingerprint,
        keyType,
        reason: `[mcp-server-ssh] 主机指纹校验失败 (MITM 风险拦截): ${formattedTarget} 已在本进程钉扎算法 (${pinnedTypes})，拒绝接受未经 known_hosts 授权的新算法公钥 (${keyType} ${fingerprint})`,
      };
    }

    // 6. 未知主机分支处理
    if (this.policy === "strict") {
      return {
        allowed: false,
        fingerprint,
        keyType,
        reason: `[mcp-server-ssh] 主机指纹校验失败 (strict 模式): 目标主机 ${formattedTarget} (${keyType} ${fingerprint}) 未收录于 ${
          fileReadable ? this.knownHostsPath : "known_hosts"
        }，拒绝建立连接`,
      };
    }

    if (this.policy === "tofu") {
      this.pinInMemory(formattedTarget, keyType, keyBuf);
      const line = `${formattedTarget} ${keyType} ${keyBuf.toString("base64")}\n`;
      try {
        const dir = path.dirname(this.knownHostsPath);
        if (!fs.existsSync(dir)) {
          fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        }
        fs.appendFileSync(this.knownHostsPath, line, { encoding: "utf-8", mode: 0o600 });
        this.warnWriter(
          `[mcp-server-ssh] [TOFU] 已首次信任并持久化主机 ${formattedTarget} 公钥指纹 (${keyType} ${fingerprint}) 至 ${this.knownHostsPath}\n`
        );
      } catch (err) {
        // ADR-0018: 只读容器或写入受限时退化为进程内存钉扎并输出显著告警
        this.warnWriter(
          `[mcp-server-ssh] [WARN] TOFU 写入 ${this.knownHostsPath} 失败 (${
            err instanceof Error ? err.message : String(err)
          })，已退化为当前进程内存级指纹钉扎: ${formattedTarget} (${keyType} ${fingerprint})\n`
        );
      }
      return { allowed: true, fingerprint, keyType };
    }

    // warn 模式：首次未知主机告警放行，同时记录内存钉扎防范同进程内后续篡改
    this.pinInMemory(formattedTarget, keyType, keyBuf);
    this.warnWriter(
      `[mcp-server-ssh] [WARN] 未知 SSH 主机 ${formattedTarget} (${keyType} ${fingerprint})，当前策略为 warn 已告警放行（生产环境建议设为 MCP_SSH_HOST_KEY_POLICY=strict 或预配置 known_hosts）\n`
    );
    return { allowed: true, fingerprint, keyType };
  }

  /**
   * 为指定目标生成供 ssh2 ConnectConfig 使用的同步 hostVerifier 回调
   *
   * @param host 目标主机
   * @param port 目标端口
   * @param onReject 可选的拒绝原因捕获回调，便于连接池对外抛出精准中文诊断异常
   * @return 符合 ssh2 规范的同步 hostVerifier 函数；policy=off 时返回 undefined
   */
  public createSsh2Verifier(
    host: string,
    port: number,
    onReject?: (reason: string) => void
  ): ((key: Buffer) => boolean) | undefined {
    if (this.policy === "off") {
      return undefined;
    }

    return (key: Buffer): boolean => {
      const result = this.verify(host, port, key);
      if (!result.allowed && result.reason) {
        onReject?.(result.reason);
      }
      return result.allowed;
    };
  }

  /**
   * 写入进程内存钉扎表
   */
  private pinInMemory(target: string, keyType: string, keyBuf: Buffer): void {
    let byType = this.memoryPins.get(target);
    if (!byType) {
      byType = new Map<string, Buffer>();
      this.memoryPins.set(target, byType);
    }
    byType.set(keyType, Buffer.from(keyBuf));
  }
}
