/**
 * OpenSSH 风格配置文件 (~/.ssh/config) 解析器
 *
 * 支持 Include 递归展开（含 Glob 与防环保护）、同行多别名拆分以及基于 mtime 的自动热加载。
 *
 * @author Ateng
 * @since 2026-10-03
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import SSHConfig from "ssh-config";
import type { SSHConnectParams } from "../types/connection.js";

/**
 * 主机别名配置概要
 */
export interface ConfiguredHostSummary {
  alias: string;
  hostName?: string;
  user?: string;
  port?: number;
  proxyJump?: string;
}

/**
 * Include 递归展开最大深度上限（防止异常配置循环包含）
 */
const MAX_INCLUDE_DEPTH = 8;

/**
 * 将轻量文件名通配符（* 与 ?）转换为正则表达式
 */
function globSegmentToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`);
}

/**
 * 展开单条 Include 路径（支持 ~、相对 ~/.ssh 路径及单级文件名通配符如 config.d/*.conf）
 */
function expandIncludePattern(rawPattern: string, baseDir: string): string[] {
  let target = rawPattern.trim().replace(/^["']|["']$/g, "");
  if (!target) {
    return [];
  }

  if (target.startsWith("~/") || target.startsWith("~\\")) {
    target = path.join(os.homedir(), target.slice(2));
  } else if (!path.isAbsolute(target)) {
    target = path.join(baseDir, target);
  }

  // 无通配符时直接检查文件存在性
  if (!target.includes("*") && !target.includes("?")) {
    try {
      if (fs.existsSync(target) && fs.statSync(target).isFile()) {
        return [target];
      }
    } catch {
      // 忽略无权限或不可读文件
    }
    return [];
  }

  // 含通配符时在父目录内按模式匹配（按字典序稳定排序，符合 OpenSSH 约定）
  const parentDir = path.dirname(target);
  const fileGlob = path.basename(target);
  try {
    if (!fs.existsSync(parentDir) || !fs.statSync(parentDir).isDirectory()) {
      return [];
    }
    const rx = globSegmentToRegex(fileGlob);
    return fs
      .readdirSync(parentDir)
      .filter((name) => rx.test(name))
      .sort()
      .map((name) => path.join(parentDir, name))
      .filter((full) => {
        try {
          return fs.statSync(full).isFile();
        } catch {
          return false;
        }
      });
  } catch {
    return [];
  }
}

/**
 * 从 Host 指令值中提取所有明确命名的非通配符别名（支持字符串空格多别名与字符串数组）
 */
function extractHostAliases(rawValue: unknown): string[] {
  const tokens: string[] = [];
  if (typeof rawValue === "string") {
    tokens.push(...rawValue.trim().split(/\s+/));
  } else if (Array.isArray(rawValue)) {
    for (const item of rawValue) {
      if (typeof item === "string") {
        tokens.push(...item.trim().split(/\s+/));
      } else if (item && typeof item === "object" && "val" in item && typeof (item as any).val === "string") {
        tokens.push(...(item as any).val.trim().split(/\s+/));
      }
    }
  }

  return tokens
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && !t.includes("*") && !t.includes("?") && !t.startsWith("!"));
}

/**
 * SSH 配置文件解析器构造选项
 */
export interface SSHConfigParserOptions {
  /** 指定物理配置文件路径（缺省默认 ~/.ssh/config） */
  filePath?: string;
}

/**
 * SSH 配置文件解析与别名查找器
 */
export class SSHConfigParser {
  private config: any;
  private readonly isStaticContent: boolean;
  private readonly configFilePath?: string;
  /** 记录主文件与所有 Include 文件的 mtimeMs，用于变更自动热加载 */
  private watchedMtimes = new Map<string, number>();

  /**
   * 初始化 SSH 配置解析器
   *
   * @param configContentOrOptions 可选的配置文本内容或文件路径选项；未传入时默认读取本地 ~/.ssh/config
   */
  constructor(configContentOrOptions?: string | SSHConfigParserOptions) {
    if (typeof configContentOrOptions === "string") {
      this.isStaticContent = true;
      this.config = SSHConfig.parse(configContentOrOptions);
    } else {
      this.isStaticContent = false;
      this.configFilePath =
        configContentOrOptions?.filePath ?? path.join(os.homedir(), ".ssh", "config");
      this.reloadFromDisk();
    }
  }

  /**
   * 检测物理配置文件及其 Include 依赖是否有更新，若有变化自动热重载
   */
  private ensureFresh(): void {
    if (this.isStaticContent || !this.configFilePath) {
      return;
    }

    // 检查主文件与已跟踪的所有 Include 文件 mtime 是否变化
    let needsReload = false;
    if (this.watchedMtimes.size === 0) {
      if (fs.existsSync(this.configFilePath)) {
        needsReload = true;
      }
    } else {
      for (const [filePath, prevMtime] of this.watchedMtimes.entries()) {
        try {
          const stat = fs.statSync(filePath);
          if (stat.mtimeMs !== prevMtime) {
            needsReload = true;
            break;
          }
        } catch {
          needsReload = true;
          break;
        }
      }
    }

    if (needsReload) {
      this.reloadFromDisk();
    }
  }

  /**
   * 从磁盘读取并递归展开 Include 指令后重新解析 SSH 配置
   */
  private reloadFromDisk(): void {
    this.watchedMtimes.clear();
    if (!this.configFilePath || !fs.existsSync(this.configFilePath)) {
      this.config = SSHConfig.parse("");
      return;
    }

    const visitedRealPaths = new Set<string>();
    const expandedContent = this.readAndExpandIncludes(
      this.configFilePath,
      path.dirname(this.configFilePath),
      visitedRealPaths,
      0
    );
    this.config = SSHConfig.parse(expandedContent);
  }

  /**
   * 递归读取配置文件并按 OpenSSH 顺序内联展开 Include 指令（带防环与深度上限）
   */
  private readAndExpandIncludes(
    filePath: string,
    baseDir: string,
    visited: Set<string>,
    depth: number
  ): string {
    if (depth > MAX_INCLUDE_DEPTH) {
      return "";
    }

    let realPath = filePath;
    try {
      realPath = fs.realpathSync(filePath);
    } catch {
      return "";
    }

    if (visited.has(realPath)) {
      return "";
    }
    visited.add(realPath);

    let content = "";
    try {
      const stat = fs.statSync(realPath);
      this.watchedMtimes.set(realPath, stat.mtimeMs);
      content = fs.readFileSync(realPath, "utf-8");
    } catch {
      return "";
    }

    const lines = content.split(/\r?\n/);
    const outputLines: string[] = [];

    for (const line of lines) {
      const trimmed = line.trim();
      if (/^Include\s+/i.test(trimmed)) {
        const patterns = trimmed
          .replace(/^Include\s+/i, "")
          .trim()
          .split(/\s+/)
          .filter(Boolean);
        for (const pat of patterns) {
          const matchedFiles = expandIncludePattern(pat, baseDir);
          for (const includedFile of matchedFiles) {
            const expanded = this.readAndExpandIncludes(
              includedFile,
              baseDir,
              visited,
              depth + 1
            );
            if (expanded) {
              outputLines.push(expanded);
            }
          }
        }
      } else {
        outputLines.push(line);
      }
    }

    return outputLines.join("\n");
  }

  /**
   * 列出所有明确命名（非通配符）的 Host 别名列表（支持同行多别名并自动去重）
   *
   * @return 明确配置的主机别名摘要列表（无匹配时返回空列表）
   */
  public listHosts(): ConfiguredHostSummary[] {
    this.ensureFresh();
    const results: ConfiguredHostSummary[] = [];
    if (!this.config) {
      return results;
    }

    const seen = new Set<string>();
    for (const entry of this.config) {
      if (entry.param === "Host" && entry.value) {
        const aliases = extractHostAliases(entry.value);
        for (const alias of aliases) {
          if (seen.has(alias)) {
            continue;
          }
          seen.add(alias);
          const computed = this.config.compute(alias);
          results.push({
            alias,
            hostName: computed.HostName,
            user: computed.User,
            port: computed.Port ? Number.parseInt(String(computed.Port), 10) : undefined,
            proxyJump: computed.ProxyJump,
          });
        }
      }
    }

    return results;
  }

  /**
   * 根据别名解析出完整的连接参数配置
   *
   * @param alias 目标主机别名（如 "prod-api"）
   * @return 完整的 SSHConnectParams，若未找到对应配置则返回 null
   */
  public resolveHost(alias: string): SSHConnectParams | null {
    this.ensureFresh();
    if (!this.config) {
      return null;
    }

    // 检查是否存在显式匹配该别名的 Host 块（兼容单别名与同行多别名声明）
    let matchedExplicitHost = false;
    for (const entry of this.config) {
      if (entry.param === "Host" && entry.value) {
        const aliases = extractHostAliases(entry.value);
        if (aliases.includes(alias)) {
          matchedExplicitHost = true;
          break;
        }
      }
    }
    if (!matchedExplicitHost) {
      return null;
    }

    const computed = this.config.compute(alias);
    const host = computed.HostName || alias;
    const port = computed.Port ? Number.parseInt(String(computed.Port), 10) : 22;
    const username = computed.User;
    const identityFile = Array.isArray(computed.IdentityFile)
      ? computed.IdentityFile[0]
      : computed.IdentityFile;
    const proxyJump = computed.ProxyJump;

    // 解析 ~ 路径
    let resolvedPrivateKey: string | undefined = identityFile;
    if (resolvedPrivateKey && resolvedPrivateKey.startsWith("~/")) {
      resolvedPrivateKey = path.join(os.homedir(), resolvedPrivateKey.slice(2));
    }

    return {
      host,
      port,
      username,
      privateKey: resolvedPrivateKey,
      proxyJump,
      sshConfigAlias: alias,
      setAsDefault: true,
    };
  }
}
