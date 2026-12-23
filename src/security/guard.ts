/**
 * 远程高危命令安全防御拦截守卫与安全运行模式判定中枢 (ADR-0003 / ADR-0020)
 *
 * @author Ateng
 * @since 2026-10-03
 */

import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { SafetyRuleSchema, type SafetyCheckResult, type SafetyRule } from "../types/security.js";

/**
 * 全局安全运行模式枚举 (ADR-0020)
 */
export type SecurityMode = "readonly" | "standard";

/**
 * 外部自定义安全规则文件 Schema (MCP_SSH_SAFETY_RULES_PATH)
 */
export const ExternalSafetyRulesFileSchema = z.object({
  extraRules: z.array(SafetyRuleSchema).optional(),
  whitelistPatterns: z.array(z.string().min(1)).optional(),
  readonlyExtraCommands: z.array(z.string().min(1)).optional(),
});

export type ExternalSafetyRulesFile = z.infer<typeof ExternalSafetyRulesFileSchema>;

/**
 * readonly 只读安全模式下禁止调用的全部远端写/交互/作业/隧道工具集合 (ADR-0020)
 */
export const READONLY_BLOCKED_TOOLS = new Set<string>([
  "sftp_write_file",
  "sftp_patch_file",
  "sftp_mkdir",
  "sftp_remove",
  "sftp_upload",
  "sftp_upload_dir",
  "ssh_session_start",
  "ssh_session_send",
  "ssh_session_close",
  "ssh_job_start",
  "ssh_job_kill",
  "ssh_job_clean",
  "ssh_forward_port",
  "ssh_tunnel_close",
]);

/**
 * readonly 模式下默认放行的纯只读基础命令白名单
 */
const DEFAULT_READONLY_COMMANDS = new Set<string>([
  "ls",
  "ll",
  "dir",
  "pwd",
  "cat",
  "head",
  "tail",
  "less",
  "more",
  "nl",
  "wc",
  "cut",
  "sort",
  "uniq",
  "tr",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "zgrep",
  "zcat",
  "stat",
  "file",
  "readlink",
  "realpath",
  "basename",
  "dirname",
  "which",
  "whereis",
  "type",
  "id",
  "whoami",
  "who",
  "w",
  "last",
  "groups",
  "hostname",
  "hostnamectl",
  "uname",
  "uptime",
  "date",
  "cal",
  "printenv",
  "df",
  "du",
  "free",
  "vmstat",
  "iostat",
  "mpstat",
  "sar",
  "ps",
  "pgrep",
  "pidof",
  "lsof",
  "ss",
  "netstat",
  "ip",
  "ifconfig",
  "route",
  "arp",
  "dig",
  "nslookup",
  "host",
  "ping",
  "traceroute",
  "tracepath",
  "lsblk",
  "blkid",
  "lscpu",
  "lsmem",
  "lspci",
  "lsusb",
  "mount",
  "findmnt",
  "dmesg",
  "journalctl",
  "md5sum",
  "sha1sum",
  "sha256sum",
  "sha512sum",
  "cksum",
  "diff",
  "cmp",
  "comm",
  "jq",
  "yq",
  "echo",
  "printf",
  "true",
  "false",
  "test",
  "[",
  "tree",
  "ulimit",
  "sysctl",
  "crontab",
  "lsmod",
  "nproc",
]);

/**
 * readonly 模式下按子命令受限放行的复合运维工具白名单
 */
const READONLY_SUBCOMMAND_ALLOWLIST: Record<string, Set<string>> = {
  systemctl: new Set([
    "status",
    "is-active",
    "is-enabled",
    "is-failed",
    "show",
    "cat",
    "list-units",
    "list-unit-files",
    "list-sockets",
    "list-timers",
    "list-dependencies",
  ]),
  service: new Set(["status"]),
  docker: new Set([
    "ps",
    "logs",
    "inspect",
    "stats",
    "images",
    "info",
    "version",
    "top",
    "port",
    "diff",
    "events",
    "network",
    "volume",
    "compose",
  ]),
  podman: new Set(["ps", "logs", "inspect", "stats", "images", "info", "version", "top", "port"]),
  kubectl: new Set([
    "get",
    "describe",
    "logs",
    "top",
    "version",
    "cluster-info",
    "api-resources",
    "api-versions",
    "explain",
  ]),
  git: new Set([
    "status",
    "log",
    "diff",
    "show",
    "branch",
    "rev-parse",
    "tag",
    "remote",
    "describe",
    "ls-files",
  ]),
  nginx: new Set(["-t", "-T", "-v", "-V"]),
  supervisorctl: new Set(["status", "pid", "tail"]),
  pm2: new Set(["list", "ls", "status", "describe", "show", "logs", "info", "jlist"]),
};

/**
 * 禁止被 sftp_remove 删除的顶层系统根路径自身
 */
const PROTECTED_EXACT_REMOTE_PATHS = new Set<string>([
  "/",
  "/bin",
  "/boot",
  "/dev",
  "/etc",
  "/home",
  "/lib",
  "/lib64",
  "/opt",
  "/proc",
  "/root",
  "/run",
  "/sbin",
  "/srv",
  "/sys",
  "/tmp",
  "/usr",
  "/var",
]);

/**
 * 禁止被 sftp_remove 递归删除的核心系统只读/关键目录前缀
 */
const PROTECTED_RECURSIVE_PREFIXES = [
  "/bin/",
  "/boot/",
  "/dev/",
  "/etc/",
  "/lib/",
  "/lib64/",
  "/proc/",
  "/sbin/",
  "/sys/",
  "/usr/",
];

/**
 * 致命块设备路径匹配子模式
 */
const BLOCK_DEV_PATTERN = "/dev/(?:sd[a-z][0-9]*|nvme[0-9a-z]*|vd[a-z][0-9]*|hd[a-z][0-9]*|xvd[a-z][0-9]*|mmcblk[0-9a-z]*|md[0-9]+|mapper/[^\\s;&|]+)";

/**
 * 内置的致命破坏性命令拦截规则清单
 */
const BUILTIN_LETHAL_RULES: SafetyRule[] = [
  {
    id: "lethal-rm-root",
    name: "禁止递归强制删除根目录、家目录或当前目录",
    description: "命令包含针对系统根目录 (/)、根通配符 (/*)、家目录 (~/$HOME) 或当前目录 (.) 的强制递归删除，将导致全盘或关键数据被清空。",
    pattern:
      "(?:^|\\s)(?:(?:/[a-z0-9_./-]*)?rm)(?:\\s+(?:--no-preserve-root|--recursive|--force|-[a-zA-Z]+))*\\s+(?:/|/\\*|/var/\\.\\.|\\.|\\./\\*|~|\\$HOME|\\$\\{HOME\\})(?:\\s+--no-preserve-root)?(?:\\s|$)",
    severity: "critical",
    enabled: true,
  },
  {
    id: "lethal-find-delete-root",
    name: "禁止使用 find 对根目录实施删除",
    description: "命令企图通过 find / -delete 或 -exec rm 清空系统根目录文件。",
    pattern: "(?:^|\\s)(?:/[a-z0-9_./-]*)?find\\s+/(?:\\s+|$).*(?:-delete|-exec\\s+(?:/[a-z0-9_./-]*)?rm\\b)",
    severity: "critical",
    enabled: true,
  },
  {
    id: "lethal-mkfs",
    name: "禁止块设备格式化",
    description: "命令尝试直接对底层磁盘块设备执行 mkfs 格式化，将导致设备文件系统被彻底覆写。",
    pattern: `(?:^|\\s)(?:/[a-z0-9_./-]*)?mkfs(?:\\.[a-z0-9]+)?\\s+(?:-[^\\s]+\\s+)*${BLOCK_DEV_PATTERN}`,
    severity: "critical",
    enabled: true,
  },
  {
    id: "lethal-dd-disk",
    name: "禁止底层磁盘覆写",
    description: "命令使用 dd 绕过文件系统直接向磁盘设备写入原始数据，将破坏分区表与关键数据。",
    pattern: `(?:^|\\s)(?:/[a-z0-9_./-]*)?dd\\s+.*of=${BLOCK_DEV_PATTERN}`,
    severity: "critical",
    enabled: true,
  },
  {
    id: "lethal-wipe-disk",
    name: "禁止擦除磁盘签名或粉碎块设备",
    description: "命令使用 wipefs / shred / blkdiscard 直接破坏底层块设备数据或文件系统签名。",
    pattern: `(?:^|\\s)(?:/[a-z0-9_./-]*)?(?:wipefs|shred|blkdiscard)\\s+.*${BLOCK_DEV_PATTERN}`,
    severity: "critical",
    enabled: true,
  },
  {
    id: "lethal-overwrite-dev",
    name: "禁止重定向清空磁盘设备",
    description: "命令通过 Shell 重定向符号尝试直接向物理/虚拟磁盘设备写入清空数据。",
    pattern: `>\\s*${BLOCK_DEV_PATTERN}`,
    severity: "critical",
    enabled: true,
  },
  {
    id: "shutdown-reboot",
    name: "禁止系统关机与重启",
    description: "命令将导致远程 Linux 系统停机、关机或重启，破坏服务可用性并中断 SSH 连接。",
    pattern:
      "^(?:(?:/[a-z0-9_./-]*)?(?:shutdown(?:\\s+-[a-zA-Z]+)?(?:\\s+now)?|reboot|poweroff|halt|(?:tel)?init\\s+[06]|systemctl\\s+(?:poweroff|reboot|halt|kexec)))(?:\\s+.*)?$",
    severity: "critical",
    enabled: true,
  },
  {
    id: "fork-bomb",
    name: "禁止 Fork 炸弹攻击",
    description: "命令包含消耗内核全部 PID 与进程资源导致宕机的 Fork 炸弹代码。",
    pattern: ":\\s*\\(\\s*\\)\\s*\\{\\s*:\\s*\\|\\s*:\\s*&\\s*\\}\\s*;\\s*:|([a-zA-Z_][a-zA-Z0-9_]*)\\s*\\(\\s*\\)\\s*\\{\\s*\\1\\s*\\|\\s*\\1\\s*&\\s*\\}\\s*;\\s*\\1",
    severity: "critical",
    enabled: true,
  },
  {
    id: "lethal-chmod-zero",
    name: "禁止清空系统根文件权限",
    description: "命令尝试清空根目录或全盘权限为 000，将直接导致整个系统所有应用和进程瘫痪。",
    pattern: "(?:^|\\s)(?:/[a-z0-9_./-]*)?chmod\\s+(?:-[a-zA-Z]*R[a-zA-Z]*\\s+|(?:--recursive\\s+))?(?:000|0|a-rwx)\\s+(?:/|/\\*)(?:\\s|$)",
    severity: "critical",
    enabled: true,
  },
];

/**
 * 校验远端路径是否允许被 sftp_remove 删除 (ADR-0020 纵深防护)
 *
 * @param remotePath 原始或已归一化的 POSIX 路径
 * @param recursive 是否启用了递归删除
 * @throws 当企图删除系统根目录自身或递归删除核心系统子树时抛出安全异常
 */
export function assertRemotePathDeletable(remotePath: string, recursive: boolean): void {
  const normalized = path.posix.normalize(remotePath).replace(/\/+$/, "") || "/";

  if (PROTECTED_EXACT_REMOTE_PATHS.has(normalized)) {
    throw new Error(
      `[mcp-server-ssh] 安全拦截: 禁止删除受保护的系统关键路径 "${normalized}"`
    );
  }

  if (recursive) {
    for (const prefix of PROTECTED_RECURSIVE_PREFIXES) {
      if (normalized.startsWith(prefix)) {
        throw new Error(
          `[mcp-server-ssh] 安全拦截: 禁止对核心系统只读/配置子树 "${normalized}" 执行递归删除`
        );
      }
    }
  }
}

/**
 * 判断工具名称在当前安全运行模式下是否被允许调用 (ADR-0020)
 *
 * @param toolName MCP 工具名
 * @param securityMode 全局安全运行模式
 * @return 允许调用返回 true，否则返回 false
 */
export function isToolAllowedInSecurityMode(toolName: string, securityMode: SecurityMode): boolean {
  if (securityMode !== "readonly") {
    return true;
  }
  return !READONLY_BLOCKED_TOOLS.has(toolName);
}

/**
 * 从外部 JSON 文件加载并强校验自定义安全规则 (MCP_SSH_SAFETY_RULES_PATH)
 *
 * @param filePath JSON 规则文件路径
 * @return 解析校验后的扩展安全规则集合
 */
export function loadSafetyRulesFromFile(filePath: string): ExternalSafetyRulesFile {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`[mcp-server-ssh] 配置解析错误: 安全规则文件不存在 (${resolved})`);
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(fs.readFileSync(resolved, "utf-8"));
  } catch (err) {
    throw new Error(
      `[mcp-server-ssh] 配置解析错误: 无法解析安全规则 JSON 文件 (${resolved}): ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  const parsed = ExternalSafetyRulesFileSchema.safeParse(rawJson);
  if (!parsed.success) {
    throw new Error(
      `[mcp-server-ssh] 配置解析错误: 安全规则文件格式不合规 (${resolved}): ${parsed.error.message}`
    );
  }

  // 预检所有正则表达式语法，确保启动即熔断 (Fail-Fast)
  for (const rule of parsed.data.extraRules ?? []) {
    try {
      new RegExp(rule.pattern, "i");
    } catch (err) {
      throw new Error(
        `[mcp-server-ssh] 配置解析错误: 安全规则 "${rule.id}" 正则语法非法: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
  }
  for (const pat of parsed.data.whitelistPatterns ?? []) {
    try {
      new RegExp(pat, "i");
    } catch (err) {
      throw new Error(
        `[mcp-server-ssh] 配置解析错误: 白名单正则 "${pat}" 语法非法: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
  }

  return parsed.data;
}

/**
 * 剥离命令段前导修饰符（sudo、env、command、nohup、nice、反斜杠转义等），
 * 精确区分带值标志与布尔开关，防止贪婪吞并真实命令名（如 sudo -n shutdown / sudo -- reboot）。
 */
function stripCommandPrefixes(segment: string): string {
  const tokens = tokenizeSegment(segment.trim());
  if (tokens.length === 0) {
    return "";
  }

  let idx = 0;
  const cleanBin = (raw: string) => raw.replace(/^\\(?=[a-zA-Z/])/, "");

  const SUDO_ARG_FLAGS = new Set(["-u", "-g", "-h", "-p", "-r", "-t", "-C", "-U", "-T", "-D", "-R"]);
  const ENV_ARG_FLAGS = new Set(["-u", "-C", "-S"]);
  const NICE_ARG_FLAGS = new Set(["-n"]);

  while (idx < tokens.length) {
    const raw = tokens[idx];
    const unescaped = cleanBin(raw);
    const base = path.posix.basename(unescaped).toLowerCase();

    // 1. 前导环境变量赋值如 FOO=bar cmd
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(unescaped)) {
      idx++;
      continue;
    }

    // 2. sudo [options] [--] <cmd>
    if (base === "sudo") {
      idx++;
      while (idx < tokens.length) {
        const flag = tokens[idx];
        if (flag === "--") {
          idx++;
          break;
        }
        if (SUDO_ARG_FLAGS.has(flag)) {
          idx += 2;
          continue;
        }
        if (flag.startsWith("-") && flag.length > 1) {
          idx++;
          continue;
        }
        break;
      }
      continue;
    }

    // 3. env [options] [VAR=VAL...] [--] <cmd>
    if (base === "env") {
      idx++;
      while (idx < tokens.length) {
        const flag = tokens[idx];
        if (flag === "--") {
          idx++;
          break;
        }
        if (ENV_ARG_FLAGS.has(flag)) {
          idx += 2;
          continue;
        }
        if ((flag.startsWith("-") && flag.length > 1) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(flag)) {
          idx++;
          continue;
        }
        break;
      }
      continue;
    }

    // 4. command / nohup / nice / time 包装器
    if (base === "command" || base === "nohup" || base === "nice" || base === "time") {
      idx++;
      while (idx < tokens.length) {
        const flag = tokens[idx];
        if (flag === "--") {
          idx++;
          break;
        }
        if (base === "nice" && NICE_ARG_FLAGS.has(flag)) {
          idx += 2;
          continue;
        }
        if (flag.startsWith("-") && flag.length > 1) {
          idx++;
          continue;
        }
        break;
      }
      continue;
    }

    // 还原单条命令首词的反斜杠逃逸（如 \rm -> rm）
    if (raw !== unescaped) {
      tokens[idx] = unescaped;
    }
    break;
  }

  return tokens.slice(idx).join(" ").trim();
}

/**
 * 按引号感知的方式将复合 Shell 命令拆分为独立执行段（支持 &&、||、;、|、\n 以及子命令展开）
 */
function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  const pushCurrent = () => {
    const trimmed = current.trim();
    if (trimmed) {
      segments.push(trimmed);
    }
    current = "";
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    const next = command[i + 1];

    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }

    if (ch === "\\" && !inSingle) {
      current += ch;
      escaped = true;
      continue;
    }

    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }

    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }

    if (!inSingle && !inDouble) {
      if (ch === "\n" || ch === ";") {
        pushCurrent();
        continue;
      }
      if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
        pushCurrent();
        i++;
        continue;
      }
      if (ch === "|") {
        pushCurrent();
        continue;
      }
    }

    current += ch;
  }

  pushCurrent();

  // 提取非单引号包裹的 $(...) 与 `...` 命令替换内部子段，防止隐匿注入绕过
  const extractedSubSegments: string[] = [];
  const subCmdRegex = /\$\(([^)]+)\)|`([^`]+)`/g;
  for (const seg of segments) {
    let m: RegExpExecArray | null;
    while ((m = subCmdRegex.exec(seg)) !== null) {
      const inner = (m[1] || m[2] || "").trim();
      if (inner) {
        extractedSubSegments.push(...splitShellSegments(inner));
      }
    }
  }

  return [...segments, ...extractedSubSegments];
}

/**
 * 检测 rm 命令段是否实际携带递归+强制语义（含拆分参数 -r -f / --recursive --force）
 */
function isLethalRmSegment(normalizedSegment: string): boolean {
  const rmMatch = normalizedSegment.match(/^(?:\/[a-z0-9_./-]*)?rm\s+(.+)$/i);
  if (!rmMatch) {
    return false;
  }
  const tokens = rmMatch[1].trim().split(/\s+/);
  let hasRecursive = false;
  let hasForce = false;
  const targets: string[] = [];

  for (const token of tokens) {
    if (token === "--recursive") {
      hasRecursive = true;
    } else if (token === "--force") {
      hasForce = true;
    } else if (token.startsWith("--")) {
      continue;
    } else if (token.startsWith("-") && token.length > 1) {
      if (/[rR]/.test(token)) hasRecursive = true;
      if (/f/.test(token)) hasForce = true;
    } else {
      targets.push(token.replace(/^['"]|['"]$/g, ""));
    }
  }

  if (!hasRecursive) {
    return false;
  }

  // 对根目录、根通配、当前目录、家目录或上级跳出执行递归删除（不论是否带 -f，只要递归删 / 或 /* 或 /var/.. 均极其危险）
  const lethalTargets = new Set(["/", "/*", ".", "./", "./*", "~", "~/", "$HOME", "${HOME}"]);
  for (const t of targets) {
    if (lethalTargets.has(t) || /^\/+\*?$/.test(t) || /^\/[^/\s]+\/\.\.(?:\/.*)?$/.test(t)) {
      if (hasForce || t === "/" || t === "/*" || /^\/+\*?$/.test(t)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 检测命令原文（非引号包裹区域）是否包含输出重定向、命令替换或进程替换等写/逃逸元字符
 */
function hasReadonlyForbiddenSyntax(command: string): string | null {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    const next = command[i + 1];

    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }

    // 双引号内部也允许 $(...) 和 `...` 执行，必须一并拦截
    if (!inSingle) {
      if ((ch === "$" && next === "(") || ch === "`") {
        return "readonly 安全模式禁止使用命令替换 ($(...) 或反引号)";
      }
    }

    if (!inSingle && !inDouble) {
      if (ch === ">") {
        // 允许只读诊断中常见的 2>/dev/null（仅丢弃 stderr，不写入任何持久化文件）
        const prev = i > 0 ? command[i - 1] : "";
        const after = command.slice(i + 1);
        if (prev === "2" && /^\s*\/dev\/null(?=$|\s|[;|&])/.test(after)) {
          continue;
        }
        return "readonly 安全模式禁止使用输出重定向 (> / >>)";
      }
      if (ch === "<" && next === "(") {
        return "readonly 安全模式禁止使用进程替换 (<(...))";
      }
      if (ch === "&") {
        if (next === "&") {
          i++;
          continue;
        }
        return "readonly 安全模式禁止使用后台派生操作符 (&)";
      }
    }
  }

  return null;
}

/**
 * 简单按空白切分单段命令为词元（保留引号内容）
 */
function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && /\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur) {
    tokens.push(cur);
  }
  return tokens;
}

/**
 * 安全守卫初始化选项
 */
export interface SafetyGuardOptions {
  extraRules?: SafetyRule[];
  whitelistPatterns?: string[];
  securityMode?: SecurityMode;
  readonlyExtraCommands?: string[];
}

/**
 * 高危命令安全防御守卫
 */
export class SafetyGuard {
  private rules: SafetyRule[] = [];
  private compiledRules: Array<{ rule: SafetyRule; regex: RegExp }> = [];
  private compiledWhitelists: RegExp[] = [];
  private securityMode: SecurityMode;
  private readonlyAllowedCommands: Set<string>;

  public constructor(options?: SafetyGuardOptions) {
    this.rules = [...BUILTIN_LETHAL_RULES, ...(options?.extraRules ?? [])];
    this.securityMode = options?.securityMode ?? "standard";
    this.readonlyAllowedCommands = new Set<string>([
      ...DEFAULT_READONLY_COMMANDS,
      ...(options?.readonlyExtraCommands ?? []).map((cmd) => cmd.trim().toLowerCase()).filter(Boolean),
    ]);

    // 预编译全部黑名单正则提升匹配性能
    for (const rule of this.rules) {
      if (rule.enabled) {
        this.compiledRules.push({
          rule,
          regex: new RegExp(rule.pattern, "i"),
        });
      }
    }

    // 预编译白名单正则
    if (options?.whitelistPatterns) {
      for (const pattern of options.whitelistPatterns) {
        this.compiledWhitelists.push(new RegExp(pattern, "i"));
      }
    }
  }

  /**
   * 获取当前安全运行模式
   */
  public getSecurityMode(): SecurityMode {
    return this.securityMode;
  }

  /**
   * 检验目标 Shell 命令的安全性
   *
   * @param command 待下发的原始命令行文本
   * @return 安全检查结果
   */
  public check(command: string): SafetyCheckResult {
    const trimmed = command.trim();
    if (!trimmed) {
      return { isAllowed: true };
    }

    // 1. 白名单优先校验：若显式匹配白名单则直接放行（standard 模式下生效；readonly 下白名单不能突破只读语法约束）
    if (this.securityMode !== "readonly") {
      for (const whitelistRegex of this.compiledWhitelists) {
        if (whitelistRegex.test(trimmed)) {
          return {
            isAllowed: true,
            reason: "命令已匹配安全白名单放行规则",
          };
        }
      }
    }

    // 2. 全命令级黑名单匹配（覆盖 Fork 炸弹、整行重定向等跨段模式）
    for (const { rule, regex } of this.compiledRules) {
      if (regex.test(trimmed)) {
        return {
          isAllowed: false,
          matchedRule: rule,
          reason: `[MCP 安全守卫阻断] 命令触发高危拦截规则 [${rule.id}: ${rule.name}]：${rule.description}`,
        };
      }
    }

    // 3. 逐段拆解校验复合命令（防 && / ; / | / $(...) / 前导 sudo / 绝对路径 / 拆分参数绕过）
    const segments = splitShellSegments(trimmed);
    for (const rawSeg of segments) {
      const normalizedSeg = stripCommandPrefixes(rawSeg);
      if (!normalizedSeg) {
        continue;
      }

      if (isLethalRmSegment(normalizedSeg)) {
        const rmRule = BUILTIN_LETHAL_RULES[0];
        return {
          isAllowed: false,
          matchedRule: rmRule,
          reason: `[MCP 安全守卫阻断] 命令段 "${rawSeg}" 触发高危拦截规则 [${rmRule.id}: ${rmRule.name}]：${rmRule.description}`,
        };
      }

      for (const { rule, regex } of this.compiledRules) {
        if (regex.test(normalizedSeg)) {
          return {
            isAllowed: false,
            matchedRule: rule,
            reason: `[MCP 安全守卫阻断] 命令段 "${rawSeg}" 触发高危拦截规则 [${rule.id}: ${rule.name}]：${rule.description}`,
          };
        }
      }
    }

    // 4. readonly 安全模式：执行严格只读语法 + 逐段只读命令白名单检验 (ADR-0020)
    if (this.securityMode === "readonly") {
      return this.checkReadonlyPolicy(trimmed, segments);
    }

    return {
      isAllowed: true,
    };
  }

  /**
   * readonly 安全模式逐段白名单与禁写元字符检验
   */
  private checkReadonlyPolicy(command: string, segments: string[]): SafetyCheckResult {
    const syntaxErr = hasReadonlyForbiddenSyntax(command);
    if (syntaxErr) {
      return {
        isAllowed: false,
        reason: `[MCP 安全守卫阻断] ${syntaxErr}`,
      };
    }

    for (const rawSeg of segments) {
      // readonly 模式一律禁止 sudo 提权
      if (/^sudo\b/i.test(rawSeg.trim())) {
        return {
          isAllowed: false,
          reason: "[MCP 安全守卫阻断] readonly 安全模式禁止使用 sudo 特权提权",
        };
      }

      const tokens = tokenizeSegment(rawSeg.trim());
      if (tokens.length === 0) {
        continue;
      }

      // 跳过纯前导环境变量赋值如 LC_ALL=C grep ...
      let cmdIdx = 0;
      while (cmdIdx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[cmdIdx])) {
        cmdIdx++;
      }
      if (cmdIdx >= tokens.length) {
        continue;
      }

      const rawBin = tokens[cmdIdx];
      const baseBin = path.posix.basename(rawBin).toLowerCase();
      const args = tokens.slice(cmdIdx + 1);

      // env 仅在无后续可执行命令参数（纯列出环境变量）时放行，彻底杜绝 env sh -c / env sudo 绕过
      if (baseBin === "env") {
        const hasNonDisplayArg = args.some((a) => a !== "-0" && a !== "--null");
        if (hasNonDisplayArg) {
          return {
            isAllowed: false,
            reason: "[MCP 安全守卫阻断] readonly 安全模式仅允许无参 env 查看环境变量，禁止通过 env 间接启动子命令",
          };
        }
        continue;
      }

      // 特殊只读受限命令深度检查
      if (baseBin === "find") {
        const forbiddenFindFlag = args.find((a) =>
          ["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fls", "-fprint", "-fprint0", "-fprintf"].includes(a)
        );
        if (forbiddenFindFlag) {
          return {
            isAllowed: false,
            reason: `[MCP 安全守卫阻断] readonly 安全模式禁止 find 使用变更或执行参数 "${forbiddenFindFlag}"`,
          };
        }
        continue;
      }

      if (baseBin === "sed") {
        const hasInPlace = args.some((a) => a === "-i" || a.startsWith("-i") || a.startsWith("--in-place"));
        if (hasInPlace) {
          return {
            isAllowed: false,
            reason: "[MCP 安全守卫阻断] readonly 安全模式禁止 sed 就地修改文件 (-i / --in-place)",
          };
        }
        continue;
      }

      if (baseBin === "awk" || baseBin === "gawk") {
        const joinedArgs = args.join(" ");
        if (/\bsystem\s*\(|getline\b/.test(joinedArgs)) {
          return {
            isAllowed: false,
            reason: "[MCP 安全守卫阻断] readonly 安全模式禁止 awk 调用 system() 或外部命令",
          };
        }
        continue;
      }

      if (baseBin === "sysctl") {
        if (args.some((a) => a === "-w" || a.includes("="))) {
          return {
            isAllowed: false,
            reason: "[MCP 安全守卫阻断] readonly 安全模式禁止 sysctl 写入内核参数 (-w)",
          };
        }
        continue;
      }

      if (baseBin === "crontab") {
        if (!args.includes("-l") || args.some((a) => a === "-e" || a === "-r")) {
          return {
            isAllowed: false,
            reason: "[MCP 安全守卫阻断] readonly 安全模式仅允许 crontab -l 只读查看",
          };
        }
        continue;
      }

      // 复合工具子命令白名单检查
      const allowedSubcommands = READONLY_SUBCOMMAND_ALLOWLIST[baseBin];
      if (allowedSubcommands) {
        // 跳过全局标志（如 kubectl -n prod get pods / docker --context x ps）寻找首个子命令
        let sub: string | undefined;
        for (let i = 0; i < args.length; i++) {
          const arg = args[i];
          if (baseBin === "nginx") {
            if (allowedSubcommands.has(arg)) {
              sub = arg;
              break;
            }
          } else if (arg.startsWith("-")) {
            // 如果短标志后跟独立参数（如 -n default），跳过参数值
            if (["-n", "--namespace", "--context", "-H", "--host", "-p", "--project-name"].includes(arg)) {
              i++;
            }
            continue;
          } else {
            sub = arg.toLowerCase();
            break;
          }
        }

        if (!sub || !allowedSubcommands.has(sub)) {
          return {
            isAllowed: false,
            reason: `[MCP 安全守卫阻断] readonly 安全模式拒绝 ${baseBin} 子命令 "${sub ?? "(空)"}"，仅允许只读查询子命令`,
          };
        }

        // docker network/volume/compose 进一步要求只读子动作
        if (baseBin === "docker" && (sub === "network" || sub === "volume" || sub === "compose")) {
          const subIdx = args.findIndex((a) => a.toLowerCase() === sub);
          const nestedAction = args[subIdx + 1]?.toLowerCase();
          const allowedNested =
            sub === "compose"
              ? new Set(["ps", "logs", "config", "images", "ls", "top", "version"])
              : new Set(["ls", "inspect"]);
          if (!nestedAction || !allowedNested.has(nestedAction)) {
            return {
              isAllowed: false,
              reason: `[MCP 安全守卫阻断] readonly 安全模式拒绝 docker ${sub} ${nestedAction ?? ""}`,
            };
          }
        }
        continue;
      }

      if (this.readonlyAllowedCommands.has(baseBin)) {
        continue;
      }

      // 特殊：允许用户通过自定义 whitelistPatterns 显式放行特定完整只读命令
      const explicitlyWhitelisted = this.compiledWhitelists.some((rx) => rx.test(command));
      if (explicitlyWhitelisted) {
        continue;
      }

      return {
        isAllowed: false,
        reason: `[MCP 安全守卫阻断] readonly 安全模式禁止执行非只读白名单命令 "${rawBin}"（可通过 MCP_SSH_SAFETY_RULES_PATH 的 readonlyExtraCommands 扩展只读白名单）`,
      };
    }

    return { isAllowed: true };
  }

  /**
   * 校验目标 Shell 命令的安全性（check 方法的标准别名）
   *
   * @param command 待下发的原始命令行文本
   * @return 安全检查结果
   */
  public validate(command: string): SafetyCheckResult {
    return this.check(command);
  }

  /**
   * 断言命令安全；若触发致命规则或违反只读安全模式则直接抛出语义化异常
   *
   * @param command 待检验的命令行
   * @throws 当命中高危拦截规则时抛出 Error
   */
  public assertSafe(command: string): void {
    const result = this.check(command);
    if (!result.isAllowed) {
      throw new Error(result.reason || "命令触发高危安全拦截，拒绝执行");
    }
  }
}
