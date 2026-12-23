/**
 * 宿主机本地路径沙箱与防 Tar Slip 路径越界守卫 (ADR-0019)
 *
 * 约束 SFTP 宿主机文件读写工具仅可访问白名单根目录并解析 realpath 防范软链接逃逸；
 * 同时为流式 Tar 目录下载提供 CWE-22 Tar Slip 强制边界校验。
 *
 * @author Ateng
 * @since 2026-12-23
 */

import fs from "node:fs";
import path from "node:path";

/**
 * 本地路径沙箱配置选项
 */
export interface LocalPathSandboxOptions {
  /** 允许访问的宿主机根目录白名单列表 (MCP_SSH_LOCAL_ROOTS) */
  allowedRoots?: string[];
  /** 当前是否运行在网络暴露传输模式（sse / streamable-http） */
  isNetworkTransport?: boolean;
}

/**
 * 规范化比较路径（Windows 下统一大小写不敏感比较）
 */
function normalizeForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * 判断候选路径是否严格位于指定根目录内部（含根目录自身）
 */
function isSubPathOf(candidatePath: string, rootPath: string): boolean {
  const normCandidate = normalizeForCompare(candidatePath);
  const normRoot = normalizeForCompare(rootPath);
  if (normCandidate === normRoot) {
    return true;
  }
  const rootWithSep = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
  return normCandidate.startsWith(rootWithSep);
}

/**
 * 解析目标路径的物理真实路径（若目标尚不存在则追溯至最近已存在祖先目录解析 realpath 并拼接尾段）
 */
export function resolvePhysicalPath(targetPath: string): string {
  const absPath = path.resolve(targetPath);

  if (fs.existsSync(absPath)) {
    try {
      return fs.realpathSync(absPath);
    } catch {
      return absPath;
    }
  }

  // 向上回溯找到最近存在的祖先目录，解析其真实路径，防止经由中间软链接逃逸
  const tailSegments: string[] = [];
  let cursor = absPath;
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    tailSegments.unshift(path.basename(cursor));
    cursor = parent;
  }

  let baseReal = cursor;
  if (fs.existsSync(cursor)) {
    try {
      baseReal = fs.realpathSync(cursor);
    } catch {
      baseReal = cursor;
    }
  }

  return path.join(baseReal, ...tailSegments);
}

/**
 * 校验宿主机本地路径是否满足 Local Path Sandbox 安全边界 (ADR-0019)
 *
 * @param targetPath 待读写的宿主机路径
 * @param options 沙箱配置选项
 * @param operation 操作类型描述（read / write）
 * @return 解析校验后的规范绝对路径
 * @throws 当网络模式未配置白名单根目录，或目标路径逃逸出允许根目录时抛出异常
 */
export function assertLocalPathAllowed(
  targetPath: string,
  options?: LocalPathSandboxOptions,
  operation: "read" | "write" = "read"
): string {
  if (!targetPath || targetPath.includes("\0")) {
    throw new Error("[mcp-server-ssh] 安全拦截: 非法的宿主机本地路径（空路径或包含空字节）");
  }

  const roots = options?.allowedRoots?.filter((r) => r.trim().length > 0) ?? [];
  const isNetwork = options?.isNetworkTransport === true;

  // ADR-0019: 网络暴露模式下未显式配置 MCP_SSH_LOCAL_ROOTS 时，Fail-Closed 禁用全部宿主机文件传输
  if (isNetwork && roots.length === 0) {
    throw new Error(
      `[mcp-server-ssh] 安全拦截: 网络传输模式下已默认禁用宿主机本地文件${
        operation === "read" ? "读取" : "写入"
      }操作 (Fail-Closed)。如需启用，请显式配置环境变量 MCP_SSH_LOCAL_ROOTS 指定允许访问的宿主机根目录白名单。`
    );
  }

  // stdio 模式且未配置白名单时保持向后兼容
  if (roots.length === 0) {
    return path.resolve(targetPath);
  }

  const physicalTarget = resolvePhysicalPath(targetPath);
  const physicalRoots = roots.map((root) => resolvePhysicalPath(root));

  const matched = physicalRoots.some((root) => isSubPathOf(physicalTarget, root));
  if (!matched) {
    throw new Error(
      `[mcp-server-ssh] 安全拦截: 宿主机路径 "${targetPath}" 超出本地路径沙箱 (MCP_SSH_LOCAL_ROOTS) 允许范围，拒绝${
        operation === "read" ? "读取" : "写入"
      }`
    );
  }

  return physicalTarget;
}

/**
 * 校验流式 Tar 解压条目目标路径，彻底阻断 Tar Slip (CWE-22) 目录穿越攻击
 *
 * @param baseDir 本地解压根目录
 * @param entryName Tar 归档头部的原始条目路径名
 * @return 位于 baseDir 内部的安全绝对落盘路径
 * @throws 当条目包含空字节、绝对路径、盘符、或经由 .. 逃逸出 baseDir 时抛出异常
 */
export function assertSafeTarExtractPath(baseDir: string, entryName: string): string {
  if (!entryName || entryName.includes("\0")) {
    throw new Error(`[mcp-server-ssh] 安全拦截 (Tar Slip): 非法的归档条目名称 "${entryName}"`);
  }

  // 归一化反斜杠以便统一拦截 Windows 风格路径穿越与盘符逃逸
  const posixLike = entryName.replace(/\\/g, "/");
  if (posixLike.startsWith("/") || /^[a-zA-Z]:/.test(posixLike)) {
    throw new Error(
      `[mcp-server-ssh] 安全拦截 (Tar Slip): 拒绝解压包含绝对路径或盘符的归档条目 "${entryName}"`
    );
  }

  const physicalBase = resolvePhysicalPath(baseDir);
  const candidate = path.resolve(physicalBase, posixLike);

  if (!isSubPathOf(candidate, physicalBase)) {
    throw new Error(
      `[mcp-server-ssh] 安全拦截 (Tar Slip): 归档条目 "${entryName}" 企图越界写入目标目录 "${baseDir}" 之外`
    );
  }

  // 额外防护：若父路径已存在软链接且指向 baseDir 外部，同样拦截
  const physicalCandidate = resolvePhysicalPath(candidate);
  if (!isSubPathOf(physicalCandidate, physicalBase)) {
    throw new Error(
      `[mcp-server-ssh] 安全拦截 (Tar Slip): 归档条目 "${entryName}" 通过符号链接逃逸出目标目录 "${baseDir}"`
    );
  }

  return candidate;
}
