/**
 * SFTP POSIX 文件系统管理服务
 *
 * 具备断连 SFTP 通道级联清理、lstat 防软链接误删与系统关键路径保护、
 * Local Path Sandbox 本地路径沙箱、CWE-22 Tar Slip 防护、大文件流式行区间/尾部读取、
 * 多块原子差异补丁与 dryRun 预览能力 (ADR-0008 / ADR-0019 / ADR-0020)。
 *
 * @author Ateng
 * @since 2026-10-03
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import tar from "tar-stream";
import type { SFTPWrapper } from "ssh2";
import type { ConnectionPoolLike, ManagedConnection } from "../connection/pool.js";
import { assertRemotePathDeletable } from "../security/guard.js";
import {
  assertLocalPathAllowed,
  assertSafeTarExtractPath,
  type LocalPathSandboxOptions,
} from "../security/local-path-guard.js";
import {
  SFTPPatchFileParamsSchema,
  SFTPReadFileParamsSchema,
  type SFTPDownloadDirParams,
  type SFTPDownloadParams,
  type SFTPItem,
  type SFTPListDirParams,
  type SFTPMkdirParams,
  type SFTPPatchFileParams,
  type SFTPReadFileInputParams,
  type SFTPReadFileParams,
  type SFTPRemoveParams,
  type SFTPStatParams,
  type SFTPUploadDirParams,
  type SFTPUploadParams,
  type SFTPWriteFileParams,
} from "../types/sftp.js";

/**
 * 预编译的 Glob 匹配器
 */
interface CompiledGlobMatcher {
  exactName?: string;
  extension?: string;
  regex?: RegExp;
}

/**
 * 远程目录流式上传的可选运行时控制项
 */
export interface SFTPUploadDirOptions {
  /** 覆盖平台判断（默认 process.platform，主要用于跨平台单元测试） */
  platform?: NodeJS.Platform;
  /** 流式上传进度回调 */
  onProgress?: (info: { progress: number; message?: string }) => void;
}

/**
 * 远程目录流式下载的可选运行时控制项
 */
export interface SFTPDownloadDirOptions {
  /** 流式下载进度回调 */
  onProgress?: (info: { progress: number; message?: string }) => void;
}

/**
 * SFTP 服务初始化选项
 */
export interface SFTPServiceOptions {
  connectionPool: ConnectionPoolLike;
  /** 宿主机本地路径沙箱配置 (ADR-0019) */
  localPathSandbox?: LocalPathSandboxOptions;
}

/**
 * 格式化 POSIX 权限数字为字符标记（例如 rwxr-xr-x）
 *
 * @param mode 文件权限 mode
 * @return 标准 POSIX 权限字符
 */
function formatPermissions(mode?: number): string {
  if (typeof mode !== "number") {
    return "rw-r--r--";
  }
  const rwx = (m: number) => {
    return (
      (m & 4 ? "r" : "-") +
      (m & 2 ? "w" : "-") +
      (m & 1 ? "x" : "-")
    );
  };
  const u = rwx((mode >> 6) & 7);
  const g = rwx((mode >> 3) & 7);
  const o = rwx(mode & 7);
  return `${u}${g}${o}`;
}

/**
 * POSIX SFTP 远程文件系统服务
 */
export class SFTPService {
  private connectionPool: ConnectionPoolLike;
  private localPathSandbox?: LocalPathSandboxOptions;
  private sftpSessions = new Map<string, Promise<SFTPWrapper>>();
  private unsubscribeDisconnect?: () => void;

  public constructor(options: SFTPServiceOptions) {
    this.connectionPool = options.connectionPool;
    this.localPathSandbox = options.localPathSandbox;

    // 监听底层物理连接断开事件，立即清除已失效的 SFTP 通道缓存防止陈旧引用
    if (typeof this.connectionPool.onDisconnect === "function") {
      this.unsubscribeDisconnect = this.connectionPool.onDisconnect((connId) => {
        this.sftpSessions.delete(connId);
      });
    }
  }

  /**
   * 释放 SFTP 通道缓存并注销连接断开监听器（供网络会话关闭时调用，防监听泄漏）
   */
  public close(): void {
    if (this.unsubscribeDisconnect) {
      this.unsubscribeDisconnect();
      this.unsubscribeDisconnect = undefined;
    }
    this.sftpSessions.clear();
  }

  /**
   * 兼容确保连接可用（支持 Transparent Reconnect）
   */
  private async resolveActiveConnection(connectionId?: string): Promise<ManagedConnection> {
    const conn =
      typeof this.connectionPool.ensureConnection === "function"
        ? await this.connectionPool.ensureConnection(connectionId)
        : this.connectionPool.getConnection(connectionId);

    if (!conn) {
      const lastErr =
        typeof this.connectionPool.getLastConnectionError === "function"
          ? this.connectionPool.getLastConnectionError()
          : null;
      const detail = lastErr ? `。最近一次尝试建连失败原因: ${lastErr}` : "";
      throw new Error(
        `未找到可用的 SSH 连接 (${connectionId || "默认连接"})${detail}，请先通过 ssh_connect 建立连接`
      );
    }
    return conn;
  }

  /**
   * 读取远程文本文件内容（支持全量读取、startLine/endLine 流式行区间读取及 tailLines 大文件尾部反向流式读取）
   *
   * @param rawParams 读取入参
   * @return 文件文本内容、字节数及可选行区间元数据
   * @throws 当全量读取超过最大字节限制或读取失败时抛出异常
   */
  public async readFile(
    rawParams: SFTPReadFileInputParams
  ): Promise<{
    content: string;
    bytesRead: number;
    totalFileBytes?: number;
    startLine?: number;
    endLine?: number;
    truncated?: boolean;
  }> {
    const params: SFTPReadFileParams = SFTPReadFileParamsSchema.parse(rawParams);
    const sftp = await this.getSFTP(params.connectionId);
    const normalizedPath = path.posix.normalize(params.remotePath);
    const encoding = params.encoding ?? "utf-8";
    const maxBytes = params.maxBytes ?? 524288; // 默认 512KB

    // 1. 前置获取文件元数据
    const stats = await this.statInternal(sftp, normalizedPath);
    const fileSize = stats.size ?? 0;

    // 2. 模式 A：尾部行读取 (tailLines)，支持突破 512KB 整文件限制反向流式读取
    if (params.tailLines !== undefined) {
      return this.readTailLines(sftp, normalizedPath, fileSize, params.tailLines, maxBytes, encoding);
    }

    // 3. 模式 B：行区间读取 (startLine / endLine)，支持超大文件按需早停流式读取
    if (params.startLine !== undefined || params.endLine !== undefined) {
      const startLine = params.startLine ?? 1;
      const endLine = params.endLine;
      if (endLine !== undefined && endLine < startLine) {
        throw new Error(`参数非法: endLine (${endLine}) 不能小于 startLine (${startLine})`);
      }
      return this.readLineRange(sftp, normalizedPath, fileSize, startLine, endLine, maxBytes, encoding);
    }

    // 4. 模式 C：传统全量读取（保持严格 512KB 整文件防爆门槛）
    if (fileSize > maxBytes) {
      throw new Error(
        `超出最大读取限制：文件 "${normalizedPath}" 大小为 ${fileSize} 字节，超过设定的最大限制 ${maxBytes} 字节。建议使用 tailLines / startLine+endLine 分段读取，或使用 sftp_download 将大文件直接下载到本地。`
      );
    }

    const buffer = await this.readFullBuffer(sftp, normalizedPath);
    return {
      content: buffer.toString(encoding),
      bytesRead: fileSize,
    };
  }

  /**
   * 通过 SFTP 底层偏移流读取远程文件指定字节片段
   */
  private readRangeBuffer(
    sftp: SFTPWrapper,
    remotePath: string,
    start: number,
    end: number
  ): Promise<Buffer> {
    if (typeof (sftp as any).createReadStream !== "function") {
      return this.readFullBuffer(sftp, remotePath).then((buf) =>
        buf.subarray(start, end + 1)
      );
    }

    return new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      const stream = sftp.createReadStream(remotePath, { start, end });
      stream.on("data", (chunk: Buffer | string) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      stream.on("error", (err: Error) => {
        reject(new Error(`流式读取远程文件失败 (${remotePath}): ${err.message}`));
      });
      stream.on("end", () => {
        resolve(Buffer.concat(chunks));
      });
    });
  }

  /**
   * 完整读取远程文件 Buffer
   */
  private readFullBuffer(sftp: SFTPWrapper, remotePath: string): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
      sftp.readFile(remotePath, (err, data) => {
        if (err) {
          return reject(new Error(`读取远程文件失败 (${remotePath}): ${err.message}`));
        }
        resolve(data);
      });
    });
  }

  /**
   * 从远程文件末尾按块反向流式读取最后 N 行（单次返回严格 ≤ maxBytes）
   */
  private async readTailLines(
    sftp: SFTPWrapper,
    remotePath: string,
    fileSize: number,
    tailLines: number,
    maxBytes: number,
    encoding: "utf-8" | "ascii"
  ): Promise<{
    content: string;
    bytesRead: number;
    totalFileBytes: number;
    truncated: boolean;
  }> {
    if (fileSize === 0) {
      return { content: "", bytesRead: 0, totalFileBytes: 0, truncated: false };
    }

    const windowSize = Math.min(fileSize, maxBytes);
    const startOffset = fileSize - windowSize;
    const rawBuf =
      fileSize <= maxBytes && typeof (sftp as any).createReadStream !== "function"
        ? await this.readFullBuffer(sftp, remotePath)
        : await this.readRangeBuffer(sftp, remotePath, startOffset, fileSize - 1);

    const text = rawBuf.toString(encoding);
    const allLines = text.split(/\r?\n/);
    // 若文件以换行符结尾，移除末尾空槽再取最后 N 行
    const hasTrailingNewline = text.endsWith("\n");
    const effectiveLines =
      hasTrailingNewline && allLines[allLines.length - 1] === ""
        ? allLines.slice(0, -1)
        : allLines;

    const selected = effectiveLines.slice(-tailLines);
    const content = selected.join("\n") + (hasTrailingNewline && selected.length > 0 ? "\n" : "");
    const bytesRead = Buffer.byteLength(content, "utf-8");

    return {
      content,
      bytesRead,
      totalFileBytes: fileSize,
      truncated: startOffset > 0 && effectiveLines.length <= tailLines,
    };
  }

  /**
   * 顺序流式读取远程文件指定行区间 [startLine..endLine]（命中 endLine 或达 maxBytes 立即早停）
   */
  private async readLineRange(
    sftp: SFTPWrapper,
    remotePath: string,
    fileSize: number,
    startLine: number,
    endLine: number | undefined,
    maxBytes: number,
    encoding: "utf-8" | "ascii"
  ): Promise<{
    content: string;
    bytesRead: number;
    totalFileBytes: number;
    startLine: number;
    endLine: number;
    truncated: boolean;
  }> {
    if (fileSize === 0) {
      return {
        content: "",
        bytesRead: 0,
        totalFileBytes: 0,
        startLine,
        endLine: startLine - 1,
        truncated: false,
      };
    }

    // 兼容无 createReadStream 的轻量单测 Mock（仅对 ≤ maxBytes 小文件回退）
    if (typeof (sftp as any).createReadStream !== "function") {
      if (fileSize > maxBytes) {
        throw new Error(`超出最大读取限制：当前底层 SFTP 通道不支持流式分段读取大文件 (${fileSize} bytes)`);
      }
      const fullText = (await this.readFullBuffer(sftp, remotePath)).toString(encoding);
      const lines = fullText.split(/\r?\n/);
      const sliceEnd = endLine !== undefined ? Math.min(lines.length, endLine) : lines.length;
      const selected = lines.slice(startLine - 1, sliceEnd);
      const content = selected.join("\n");
      return {
        content,
        bytesRead: Buffer.byteLength(content, "utf-8"),
        totalFileBytes: fileSize,
        startLine,
        endLine: startLine + selected.length - 1,
        truncated: false,
      };
    }

    return new Promise((resolve, reject) => {
      const stream = sftp.createReadStream(remotePath, { highWaterMark: 64 * 1024 });
      let currentLine = 1;
      let remainder = "";
      const collectedLines: string[] = [];
      let collectedBytes = 0;
      let truncated = false;
      let finished = false;

      const finalize = () => {
        if (finished) return;
        finished = true;
        try {
          stream.destroy();
        } catch {}
        const content = collectedLines.join("\n");
        resolve({
          content,
          bytesRead: Buffer.byteLength(content, "utf-8"),
          totalFileBytes: fileSize,
          startLine,
          endLine: collectedLines.length > 0 ? startLine + collectedLines.length - 1 : startLine - 1,
          truncated,
        });
      };

      const pushLine = (line: string): boolean => {
        if (currentLine >= startLine && (endLine === undefined || currentLine <= endLine)) {
          const lineBytes = Buffer.byteLength(line, "utf-8") + (collectedLines.length > 0 ? 1 : 0);
          if (collectedBytes + lineBytes > maxBytes) {
            truncated = true;
            return false;
          }
          collectedLines.push(line);
          collectedBytes += lineBytes;
        }
        currentLine++;
        if (endLine !== undefined && currentLine > endLine) {
          return false;
        }
        return true;
      };

      stream.on("data", (chunk: Buffer | string) => {
        if (finished) return;
        const text = remainder + (Buffer.isBuffer(chunk) ? chunk.toString(encoding) : chunk);
        const parts = text.split(/\r?\n/);
        remainder = parts.pop() ?? "";

        for (const line of parts) {
          if (!pushLine(line)) {
            finalize();
            return;
          }
        }
      });

      stream.on("end", () => {
        if (finished) return;
        if (remainder.length > 0) {
          pushLine(remainder);
        }
        finalize();
      });

      stream.on("error", (err: Error) => {
        if (!finished) {
          finished = true;
          reject(new Error(`流式按行读取远程文件失败 (${remotePath}): ${err.message}`));
        }
      });
    });
  }

  /**
   * 写入并覆盖远程文本文件
   *
   * @param params 写入入参
   * @return 是否成功及写入的字节数
   * @throws 写入或目录创建失败时抛出异常
   */
  public async writeFile(
    params: SFTPWriteFileParams
  ): Promise<{ success: boolean; bytesWritten: number }> {
    const sftp = await this.getSFTP(params.connectionId);
    const normalizedPath = path.posix.normalize(params.remotePath);

    // 1. 若配置自动创建父级目录，先确保其父级目录就绪
    if (params.createDirectories !== false) {
      const parentDir = path.posix.dirname(normalizedPath);
      if (parentDir && parentDir !== "/" && parentDir !== ".") {
        await this.ensureDir(sftp, parentDir);
      }
    }

    // 2. 写入文本数据
    const contentBuffer = Buffer.from(params.content, "utf-8");
    await new Promise<void>((resolve, reject) => {
      sftp.writeFile(normalizedPath, contentBuffer, (err) => {
        if (err) {
          return reject(new Error(`写入远程文件失败 (${normalizedPath}): ${err.message}`));
        }
        resolve();
      });
    });

    return {
      success: true,
      bytesWritten: contentBuffer.length,
    };
  }

  /**
   * 列出指定远程目录下的条目及其元数据
   *
   * @param params 浏览目录入参
   * @return 目录 POSIX 路径及其条目列表
   * @throws 目录不存在或无读取权限时抛出异常
   */
  public async listDir(
    params: SFTPListDirParams
  ): Promise<{ path: string; items: SFTPItem[] }> {
    const sftp = await this.getSFTP(params.connectionId);
    const normalizedPath = path.posix.normalize(params.remotePath);

    const rawEntries = await new Promise<any[]>((resolve, reject) => {
      sftp.readdir(normalizedPath, (err, list) => {
        if (err) {
          return reject(new Error(`无法读取远程目录 (${normalizedPath}): ${err.message}`));
        }
        resolve(list ?? []);
      });
    });

    // 过滤掉 '.' 与 '..'
    const items: SFTPItem[] = rawEntries
      .filter((entry) => entry.filename !== "." && entry.filename !== "..")
      .map((entry) => this.toSFTPItem(entry.filename, entry.attrs));

    return {
      path: normalizedPath,
      items,
    };
  }

  /**
   * 获取远程文件或目录的元数据
   *
   * @param params 查询状态入参
   * @return POSIX 元数据对象
   * @throws 目标不存在或无权限时抛出异常
   */
  public async stat(
    params: SFTPStatParams
  ): Promise<{ stat: SFTPItem }> {
    const sftp = await this.getSFTP(params.connectionId);
    const normalizedPath = path.posix.normalize(params.remotePath);
    const stats = await this.statInternal(sftp, normalizedPath);

    const name = path.posix.basename(normalizedPath) || normalizedPath;
    const item = this.toSFTPItem(name, stats);

    return { stat: item };
  }

  /**
   * 创建远程目录
   *
   * @param params 创建目录入参
   * @return 是否创建成功与归一化路径
   * @throws 创建失败时抛出异常
   */
  public async mkdir(
    params: SFTPMkdirParams
  ): Promise<{ created: boolean; path: string }> {
    const sftp = await this.getSFTP(params.connectionId);
    const normalizedPath = path.posix.normalize(params.remotePath);

    if (params.recursive !== false) {
      await this.ensureDir(sftp, normalizedPath);
    } else {
      await new Promise<void>((resolve, reject) => {
        sftp.mkdir(normalizedPath, (err) => {
          if (err) {
            return reject(new Error(`创建目录失败 (${normalizedPath}): ${err.message}`));
          }
          resolve();
        });
      });
    }

    return {
      created: true,
      path: normalizedPath,
    };
  }

  /**
   * 删除远程文件或目录（内置系统关键路径保护与 lstat 防软链接跟随误删）
   *
   * @param params 删除入参
   * @return 是否成功及删除路径
   * @throws 命中受保护路径、目标不存在或无权限删除时抛出异常
   */
  public async remove(
    params: SFTPRemoveParams
  ): Promise<{ removed: boolean; path: string }> {
    const normalizedPath = path.posix.normalize(params.remotePath);

    // P0 加固：前置校验系统关键根目录与只读核心子树防误删
    assertRemotePathDeletable(normalizedPath, Boolean(params.recursive));

    const sftp = await this.getSFTP(params.connectionId);

    if (params.recursive) {
      await this.removeRecursive(sftp, normalizedPath, 0, 10);
    } else {
      // 使用 lstat 避免软链接指向目录时被误判为目录而 rmdir 失败或跟随
      let isDir = false;
      try {
        const stats = await this.lstatInternal(sftp, normalizedPath);
        const isSym = typeof stats.isSymbolicLink === "function" ? stats.isSymbolicLink() : false;
        isDir = !isSym && typeof stats.isDirectory === "function" ? stats.isDirectory() : false;
      } catch {}

      if (isDir) {
        await new Promise<void>((resolve, reject) => {
          sftp.rmdir(normalizedPath, (err) => {
            if (err) {
              return reject(new Error(`删除远程目录失败 (${normalizedPath}): ${err.message}`));
            }
            resolve();
          });
        });
      } else {
        await new Promise<void>((resolve, reject) => {
          sftp.unlink(normalizedPath, (err) => {
            if (err) {
              return reject(new Error(`删除远程文件失败 (${normalizedPath}): ${err.message}`));
            }
            resolve();
          });
        });
      }
    }

    return {
      removed: true,
      path: normalizedPath,
    };
  }

  /**
   * 将本地文件上传到远程服务器（受 Local Path Sandbox 保护）
   *
   * @param params 上传参数
   * @return 上传结果及本地/远程路径
   * @throws 越界沙箱、本地文件缺失或传输中断时抛出异常
   */
  public async upload(
    params: SFTPUploadParams
  ): Promise<{ success: boolean; localPath: string; remotePath: string }> {
    const safeLocalPath = assertLocalPathAllowed(params.localPath, this.localPathSandbox, "read");

    if (!fs.existsSync(safeLocalPath)) {
      throw new Error(`本地文件不存在: ${params.localPath}`);
    }

    const sftp = await this.getSFTP(params.connectionId);
    const normalizedRemotePath = path.posix.normalize(params.remotePath);

    // 确保远程父目录存在
    const parentDir = path.posix.dirname(normalizedRemotePath);
    if (parentDir && parentDir !== "/" && parentDir !== ".") {
      await this.ensureDir(sftp, parentDir);
    }

    await new Promise<void>((resolve, reject) => {
      sftp.fastPut(safeLocalPath, normalizedRemotePath, (err) => {
        if (err) {
          return reject(new Error(`上传文件失败 (${params.localPath} -> ${normalizedRemotePath}): ${err.message}`));
        }
        resolve();
      });
    });

    return {
      success: true,
      localPath: params.localPath,
      remotePath: normalizedRemotePath,
    };
  }

  /**
   * 从远程主机下载文件到本地（受 Local Path Sandbox 保护）
   *
   * @param params 下载参数
   * @return 下载结果及远程/本地路径
   * @throws 越界沙箱、远程文件缺失或保存失败时抛出异常
   */
  public async download(
    params: SFTPDownloadParams
  ): Promise<{ success: boolean; remotePath: string; localPath: string }> {
    const safeLocalPath = assertLocalPathAllowed(params.localPath, this.localPathSandbox, "write");

    const sftp = await this.getSFTP(params.connectionId);
    const normalizedRemotePath = path.posix.normalize(params.remotePath);

    // 确保本地目录存在
    const localDir = path.dirname(safeLocalPath);
    if (!fs.existsSync(localDir)) {
      fs.mkdirSync(localDir, { recursive: true });
    }

    await new Promise<void>((resolve, reject) => {
      sftp.fastGet(normalizedRemotePath, safeLocalPath, (err) => {
        if (err) {
          return reject(new Error(`下载文件失败 (${normalizedRemotePath} -> ${params.localPath}): ${err.message}`));
        }
        resolve();
      });
    });

    return {
      success: true,
      remotePath: normalizedRemotePath,
      localPath: params.localPath,
    };
  }

  /**
   * 对远程文本文件实施精准锚点差异补丁更新（支持单块、多块原子 edits[] 及 dryRun 差异预览）
   *
   * @param rawParams 差异补丁入参
   * @return 补丁执行结果、变更统计及可选 dryRun 差异预览
   * @throws 目标文本未匹配或匹配多处时抛出异常
   */
  public async patchFile(
    rawParams: SFTPPatchFileParams
  ): Promise<{
    success: boolean;
    remotePath: string;
    matchesReplaced: number;
    bytesBefore: number;
    bytesAfter: number;
    dryRun?: boolean;
    diffPreview?: string;
  }> {
    const params = SFTPPatchFileParamsSchema.parse(rawParams);
    const normalizedPath = path.posix.normalize(params.remotePath);

    const editList: Array<{ targetContent: string; replacementContent: string; allowMultiple: boolean }> =
      params.edits && params.edits.length > 0
        ? params.edits.map((e) => ({
            targetContent: e.targetContent,
            replacementContent: e.replacementContent,
            allowMultiple: e.allowMultiple ?? false,
          }))
        : params.targetContent !== undefined && params.replacementContent !== undefined
        ? [
            {
              targetContent: params.targetContent,
              replacementContent: params.replacementContent,
              allowMultiple: params.allowMultiple ?? false,
            },
          ]
        : [];

    if (editList.length === 0) {
      throw new Error("补丁失败：必须提供 targetContent + replacementContent 或非空的 edits 数组");
    }

    // 1. 读取原文件内容
    const { content: originalContent, bytesRead: bytesBefore } = await this.readFile({
      remotePath: normalizedPath,
      connectionId: params.connectionId,
      encoding: "utf-8",
      maxBytes: 524288,
    });

    // 2. 在内存中按序执行全部补丁校验与替换（全部命中才落盘，保证多块编辑原子性）
    let currentContent = originalContent;
    let totalMatchesReplaced = 0;
    const diffChunks: string[] = [];

    for (let i = 0; i < editList.length; i++) {
      const edit = editList[i];
      if (!currentContent.includes(edit.targetContent)) {
        throw new Error(
          `补丁失败（第 ${i + 1} 块）：待替换的目标文本块未在远程文件 "${normalizedPath}" 中找到。请确保目标文本完全一致（包含换行与缩进空格）。`
        );
      }

      const occurrences = currentContent.split(edit.targetContent).length - 1;
      if (occurrences > 1 && !edit.allowMultiple) {
        throw new Error(
          `补丁失败（第 ${i + 1} 块）：目标文本块在远程文件 "${normalizedPath}" 中匹配到了 ${occurrences} 处。为防止误伤，请包含更多上下文行以确保唯一定位，或显式传入 allowMultiple: true。`
        );
      }

      // 使用函数返回值替换以防止 $ 字符被正则引擎误展开
      if (edit.allowMultiple) {
        currentContent = currentContent.replaceAll(edit.targetContent, () => edit.replacementContent);
        totalMatchesReplaced += occurrences;
      } else {
        currentContent = currentContent.replace(edit.targetContent, () => edit.replacementContent);
        totalMatchesReplaced += 1;
      }

      if (params.dryRun) {
        const removedLines = edit.targetContent.split(/\r?\n/).map((l) => `- ${l}`).join("\n");
        const addedLines = edit.replacementContent.split(/\r?\n/).map((l) => `+ ${l}`).join("\n");
        diffChunks.push(`@@ edit #${i + 1} (matches: ${edit.allowMultiple ? occurrences : 1}) @@\n${removedLines}\n${addedLines}`);
      }
    }

    const bytesAfter = Buffer.byteLength(currentContent, "utf-8");

    // 3. dryRun 预演模式：不回写远端文件，直接返回差异摘要
    if (params.dryRun) {
      return {
        success: true,
        remotePath: normalizedPath,
        matchesReplaced: totalMatchesReplaced,
        bytesBefore,
        bytesAfter,
        dryRun: true,
        diffPreview: diffChunks.join("\n\n"),
      };
    }

    // 4. 回写文件
    const writeRes = await this.writeFile({
      remotePath: normalizedPath,
      content: currentContent,
      connectionId: params.connectionId,
      createDirectories: false,
    });

    return {
      success: true,
      remotePath: normalizedPath,
      matchesReplaced: totalMatchesReplaced,
      bytesBefore,
      bytesAfter: writeRes.bytesWritten,
    };
  }

  /**
   * 解析 .gitignore 文件内容为排除规则列表
   */
  private parseGitignoreContent(content: string): string[] {
    const patterns: string[] = [];
    const lines = content.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith("#")) {
        patterns.push(trimmed);
      }
    }
    return patterns;
  }

  /**
   * 将排除模式数组转译为远程 tar 命令的 --exclude 参数字符串
   */
  private formatExcludeArgs(excludePatterns?: string[]): string {
    if (!excludePatterns || excludePatterns.length === 0) {
      return "";
    }
    let flags = "";
    for (const pat of excludePatterns) {
      const cleaned = pat.trim();
      if (!cleaned || cleaned.startsWith("#")) {
        continue;
      }
      const escaped = cleaned.replace(/'/g, "'\\''");
      flags += ` --exclude='${escaped}'`;
    }
    return flags;
  }

  /**
   * 预编译 Glob 匹配规则，支持 `**\/`、`/**`、`*.ext` 与精确路径段匹配
   */
  private compileGlobMatchers(patterns: string[]): CompiledGlobMatcher[] {
    const compiled: CompiledGlobMatcher[] = [];

    for (const rawPattern of patterns) {
      const pattern = rawPattern.trim();
      if (!pattern || pattern.startsWith("#")) continue;
      const cleanPattern = pattern.replace(/^\/+|\/+$/g, "");
      if (!cleanPattern) continue;

      if (cleanPattern.startsWith("*.") && !cleanPattern.includes("/")) {
        compiled.push({ extension: cleanPattern.slice(1) });
      } else if (!cleanPattern.includes("*") && !cleanPattern.includes("?") && !cleanPattern.includes("/")) {
        compiled.push({ exactName: cleanPattern });
      } else {
        const escaped = cleanPattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
        const regexBody = escaped
          .replace(/\?/g, "[^/]")
          .replace(/\*\*\//g, "(?:.*/)?")
          .replace(/\/\*\*/g, "(?:/.*)?")
          .replace(/\*\*/g, ".*")
          .replace(/(?<!\.)\*/g, "[^/]*");

        try {
          compiled.push({
            regex: new RegExp(`^(?:.*/)?${regexBody}(?:/.*)?$`),
          });
        } catch {
          // 非法正则忽略
        }
      }
    }

    return compiled;
  }

  /**
   * 判断相对路径是否命中任意预编译 Glob 匹配器
   */
  private matchesCompiledGlob(relPath: string, matchers: CompiledGlobMatcher[]): boolean {
    const parts = relPath.split("/");
    const filename = parts[parts.length - 1];

    for (const matcher of matchers) {
      if (matcher.exactName && (filename === matcher.exactName || parts.includes(matcher.exactName))) {
        return true;
      }
      if (matcher.extension && filename.endsWith(matcher.extension)) {
        return true;
      }
      if (matcher.regex && matcher.regex.test(relPath)) {
        return true;
      }
    }

    return false;
  }

  /**
   * 仅读取文件前 2 个字节探测是否包含 Shebang (`#!`) 头
   */
  private hasShebangSync(filePath: string, fileSize: number): boolean {
    if (fileSize < 2) return false;
    let fd: number | undefined;
    try {
      fd = fs.openSync(filePath, "r");
      const header = Buffer.allocUnsafe(2);
      const bytesRead = fs.readSync(fd, header, 0, 2, 0);
      return bytesRead === 2 && header[0] === 0x23 && header[1] === 0x21;
    } catch {
      return false;
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
    }
  }

  /**
   * 解析 Tar 归档条目的 POSIX 权限位（Windows 下执行可执行权限补偿）
   */
  private resolveTarEntryMode(ctx: {
    fullPath: string;
    relPath: string;
    isDir: boolean;
    stat: fs.Stats;
    platform: NodeJS.Platform;
    executableMatchers: CompiledGlobMatcher[];
  }): number {
    if (ctx.platform !== "win32") {
      return ctx.stat.mode;
    }
    if (ctx.isDir) {
      return 0o755;
    }
    if (
      ctx.relPath.endsWith(".sh") ||
      this.matchesCompiledGlob(ctx.relPath, ctx.executableMatchers) ||
      this.hasShebangSync(ctx.fullPath, ctx.stat.size)
    ) {
      return 0o755;
    }
    return 0o644;
  }

  /**
   * 将本地目录树通过纯 JS 流式 Tar 打包流式上传解压至远程主机（受 Local Path Sandbox 保护）
   */
  public async uploadDir(
    params: SFTPUploadDirParams,
    options?: SFTPUploadDirOptions
  ): Promise<{
    success: boolean;
    localPath: string;
    remotePath: string;
    totalFiles: number;
    totalBytes: number;
  }> {
    const safeLocalPath = assertLocalPathAllowed(params.localPath, this.localPathSandbox, "read");
    const conn = await this.resolveActiveConnection(params.connectionId);

    if (!fs.existsSync(safeLocalPath) || !fs.statSync(safeLocalPath).isDirectory()) {
      throw new Error(`本地目录不存在或不是有效目录: ${params.localPath}`);
    }

    const normalizedRemotePath = path.posix.normalize(params.remotePath);
    const escapedRemote = normalizedRemotePath.replace(/'/g, "'\\''");
    const platform = options?.platform ?? process.platform;
    const useCompress = params.compress !== false;

    const excludePatterns: string[] = [...(params.excludePatterns || [])];
    if (params.excludeGit !== false) {
      excludePatterns.push(".git");
    }
    if (params.useGitignore !== false) {
      const gitignorePath = path.join(safeLocalPath, ".gitignore");
      if (fs.existsSync(gitignorePath)) {
        try {
          const content = fs.readFileSync(gitignorePath, "utf-8");
          excludePatterns.push(...this.parseGitignoreContent(content));
        } catch {}
      }
    }

    const compiledExcludes = this.compileGlobMatchers(excludePatterns);
    const compiledExecutables = this.compileGlobMatchers(params.executablePatterns || []);

    const pack = tar.pack();
    let totalFiles = 0;
    let totalBytes = 0;
    let lastProgressAt = 0;

    const emitProgress = (force = false, currentFile?: string) => {
      if (!options?.onProgress) return;
      const now = Date.now();
      if (!force && now - lastProgressAt < 300) return;
      lastProgressAt = now;
      options.onProgress({
        progress: totalFiles,
        message: currentFile
          ? `已流式传输 ${totalFiles} 个文件 (${totalBytes} bytes): ${currentFile}`
          : `已完成流式传输 ${totalFiles} 个文件 (${totalBytes} bytes)`,
      });
    };

    const tarFlags = useCompress ? "-xzf" : "-xf";
    const remoteCmd = `mkdir -p '${escapedRemote}' && tar ${tarFlags} - -C '${escapedRemote}'`;
    const MAX_RECURSION_DEPTH = 64;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let gzipStream: zlib.Gzip | undefined;
      let activeReadStream: fs.ReadStream | undefined;

      const failOnce = (error: Error) => {
        if (settled) return;
        settled = true;
        activeReadStream?.destroy();
        gzipStream?.destroy();
        pack.destroy();
        reject(error);
      };

      conn.client.exec(remoteCmd, (err, stream) => {
        if (err) {
          return failOnce(new Error(`创建远程解压通道失败: ${err.message}`));
        }

        let stderrOutput = "";
        stream.stderr.on("data", (chunk: Buffer) => {
          stderrOutput += chunk.toString("utf-8");
        });

        let exitCode: number | undefined;
        stream.on("exit", (code: number) => {
          exitCode = code;
        });

        stream.on("error", (streamErr: Error) => {
          failOnce(new Error(`远程解压流异常: ${streamErr.message}`));
        });

        stream.on("close", (code?: number) => {
          if (settled) return;
          const finalCode = code ?? exitCode ?? 0;
          if (finalCode === 0) {
            settled = true;
            emitProgress(true);
            resolve();
          } else {
            failOnce(new Error(`远程目录解包失败 (退出码 ${finalCode}): ${stderrOutput}`));
          }
        });

        if (useCompress) {
          gzipStream = zlib.createGzip({ level: zlib.constants.Z_BEST_SPEED });
          gzipStream.on("error", (gzipErr: Error) => failOnce(gzipErr));
          pack.pipe(gzipStream).pipe(stream);
        } else {
          pack.pipe(stream);
        }

        const walkAndPack = async (currentDir: string, depth: number): Promise<void> => {
          if (depth > MAX_RECURSION_DEPTH) {
            throw new Error(`目录递归深度超过安全上限 (${MAX_RECURSION_DEPTH}): ${currentDir}`);
          }

          const entries = await fs.promises.readdir(currentDir);
          for (const entryName of entries) {
            if (settled) return;

            const fullPath = path.join(currentDir, entryName);
            const relPath = path.relative(safeLocalPath, fullPath).replace(/\\/g, "/");

            if (this.matchesCompiledGlob(relPath, compiledExcludes)) {
              continue;
            }

            const stat = await fs.promises.lstat(fullPath);
            if (stat.isSymbolicLink()) {
              continue;
            }

            if (stat.isDirectory()) {
              const mode = this.resolveTarEntryMode({
                fullPath,
                relPath,
                isDir: true,
                stat,
                platform,
                executableMatchers: compiledExecutables,
              });
              pack.entry({ name: relPath, type: "directory", mode });
              await walkAndPack(fullPath, depth + 1);
            } else if (stat.isFile()) {
              totalFiles++;
              totalBytes += stat.size;
              const mode = this.resolveTarEntryMode({
                fullPath,
                relPath,
                isDir: false,
                stat,
                platform,
                executableMatchers: compiledExecutables,
              });

              await new Promise<void>((entryResolve, entryReject) => {
                const entryStream = pack.entry({
                  name: relPath,
                  size: stat.size,
                  mode,
                  mtime: stat.mtime,
                });

                const readStream = fs.createReadStream(fullPath);
                activeReadStream = readStream;

                const onError = (streamErr: Error) => {
                  readStream.destroy();
                  entryStream.destroy();
                  activeReadStream = undefined;
                  entryReject(streamErr);
                };

                readStream.on("error", onError);
                entryStream.on("error", onError);
                entryStream.on("finish", () => {
                  activeReadStream = undefined;
                  entryResolve();
                });
                readStream.pipe(entryStream);
              });

              emitProgress(totalFiles === 1, relPath);
            }
          }
        };

        walkAndPack(safeLocalPath, 0)
          .then(() => {
            if (!settled) {
              pack.finalize();
            }
          })
          .catch((walkErr: unknown) => {
            failOnce(walkErr instanceof Error ? walkErr : new Error(String(walkErr)));
          });
      });
    });

    return {
      success: true,
      localPath: params.localPath,
      remotePath: normalizedRemotePath,
      totalFiles,
      totalBytes,
    };
  }

  /**
   * 将远程目录通过流式 Tar 打包并在本地流式解压下载（强制防 Tar Slip CWE-22、受 Local Path Sandbox 保护、支持 compress 与进度通知）
   */
  public async downloadDir(
    params: SFTPDownloadDirParams,
    options?: SFTPDownloadDirOptions
  ): Promise<{
    success: boolean;
    remotePath: string;
    localPath: string;
    totalFiles?: number;
  }> {
    const safeLocalPath = assertLocalPathAllowed(params.localPath, this.localPathSandbox, "write");
    const conn = await this.resolveActiveConnection(params.connectionId);

    const normalizedRemotePath = path.posix.normalize(params.remotePath);
    const escapedRemote = normalizedRemotePath.replace(/'/g, "'\\''");
    const useCompress = params.compress !== false;

    if (!fs.existsSync(safeLocalPath)) {
      fs.mkdirSync(safeLocalPath, { recursive: true });
    }

    const excludePatterns: string[] = [...(params.excludePatterns || [])];
    if (params.useGitignore !== false) {
      try {
        const gitignoreRemote = path.posix.join(normalizedRemotePath, ".gitignore");
        const { content } = await this.readFile({
          remotePath: gitignoreRemote,
          connectionId: params.connectionId,
        });
        excludePatterns.push(...this.parseGitignoreContent(content));
      } catch {}
    }

    const excludeFlags = this.formatExcludeArgs(excludePatterns);
    const tarFlags = useCompress ? "-czf" : "-cf";
    const remoteCmd = `tar${excludeFlags} ${tarFlags} - -C '${escapedRemote}' .`;

    let totalFiles = 0;
    let lastProgressAt = 0;
    const emitProgress = (force = false, currentFile?: string) => {
      if (!options?.onProgress) return;
      const now = Date.now();
      if (!force && now - lastProgressAt < 300) return;
      lastProgressAt = now;
      options.onProgress({
        progress: totalFiles,
        message: currentFile
          ? `已流式下载 ${totalFiles} 个文件: ${currentFile}`
          : `已完成流式下载 ${totalFiles} 个文件`,
      });
    };

    await new Promise<void>((resolve, reject) => {
      conn.client.exec(remoteCmd, (err, stream) => {
        if (err) {
          return reject(new Error(`创建远程打包下载通道失败: ${err.message}`));
        }

        const gunzip = useCompress ? zlib.createGunzip() : undefined;
        const extract = tar.extract();
        let isSettled = false;

        const onError = (error: Error) => {
          if (!isSettled) {
            isSettled = true;
            try {
              gunzip?.unpipe(extract);
              gunzip?.destroy();
              extract.destroy();
              stream.close?.();
            } catch {}
            reject(error);
          }
        };

        let stderrOutput = "";
        stream.stderr.on("data", (chunk: Buffer) => {
          stderrOutput += chunk.toString("utf-8");
        });

        let exitCode: number | undefined;
        stream.on("exit", (code: number) => {
          exitCode = code;
        });

        stream.on("close", (code?: number) => {
          const finalCode = code ?? exitCode ?? 0;
          if (finalCode !== 0 && !isSettled) {
            isSettled = true;
            reject(new Error(`远程目录打包下载失败 (退出码 ${finalCode}): ${stderrOutput}`));
          }
        });

        gunzip?.on("error", onError);
        extract.on("error", onError);

        extract.on("entry", (header, entryStream, next) => {
          // 跳过符号链接/硬链接，防范恶意远端借软链接写入宿主机敏感文件
          if (header.type === "symlink" || header.type === "link") {
            entryStream.resume();
            entryStream.on("end", next);
            return;
          }

          // P0 加固：CWE-22 Tar Slip 强制边界校验
          let destPath: string;
          try {
            const cleanName = header.name === "." || header.name === "./" ? "." : header.name;
            destPath =
              cleanName === "."
                ? safeLocalPath
                : assertSafeTarExtractPath(safeLocalPath, cleanName);
          } catch (slipErr: any) {
            entryStream.resume();
            onError(slipErr instanceof Error ? slipErr : new Error(String(slipErr)));
            return;
          }

          if (header.type === "directory") {
            try {
              fs.mkdirSync(destPath, { recursive: true });
              entryStream.resume();
              entryStream.on("end", next);
            } catch (err: any) {
              next(err);
            }
          } else {
            try {
              fs.mkdirSync(path.dirname(destPath), { recursive: true });
              const writeStream = fs.createWriteStream(destPath);
              entryStream.pipe(writeStream);
              writeStream.on("finish", () => {
                totalFiles++;
                emitProgress(totalFiles === 1, header.name);
                next();
              });
              writeStream.on("error", next);
            } catch (err: any) {
              next(err);
            }
          }
        });

        extract.on("finish", () => {
          if (!isSettled) {
            isSettled = true;
            emitProgress(true);
            resolve();
          }
        });

        const stdoutStream = (stream as any).stdout ?? stream;
        if (gunzip) {
          stdoutStream.pipe(gunzip).pipe(extract);
        } else {
          stdoutStream.pipe(extract);
        }
      });
    });

    return {
      success: true,
      remotePath: normalizedRemotePath,
      localPath: params.localPath,
      totalFiles,
    };
  }

  /**
   * 获取并缓存复用指定连接的 SFTP 会话通道
   */
  private async getSFTP(connectionId?: string): Promise<SFTPWrapper> {
    const conn = await this.resolveActiveConnection(connectionId);

    const existingPromise = this.sftpSessions.get(conn.id);
    if (existingPromise) {
      return existingPromise;
    }

    const sftpPromise = new Promise<SFTPWrapper>((resolve, reject) => {
      conn.client.sftp((err, sftp) => {
        if (err) {
          this.sftpSessions.delete(conn.id);
          return reject(new Error(`建立 SFTP 通道失败 (${conn.id}): ${err.message}`));
        }

        sftp.on("close", () => {
          this.sftpSessions.delete(conn.id);
        });
        sftp.on("end", () => {
          this.sftpSessions.delete(conn.id);
        });

        resolve(sftp);
      });
    });

    this.sftpSessions.set(conn.id, sftpPromise);
    return sftpPromise;
  }

  /**
   * 递归级联删除目录与文件（强制使用 lstat 绝不跟随软链接、内置深度限制与关键路径复检）
   */
  private async removeRecursive(
    sftp: SFTPWrapper,
    remotePath: string,
    depth: number,
    maxDepth: number
  ): Promise<void> {
    if (depth > maxDepth) {
      throw new Error(`递归删除超出最大安全深度限制 (${maxDepth})，已终止以防潜在软链接循环或越界`);
    }

    let isDir = false;
    try {
      const stats = await this.lstatInternal(sftp, remotePath);
      const isSym = typeof stats.isSymbolicLink === "function" ? stats.isSymbolicLink() : false;
      // 软链接严禁递归进入，直接作为普通链接项 unlink
      isDir = !isSym && typeof stats.isDirectory === "function" ? stats.isDirectory() : false;
    } catch {
      return;
    }

    if (isDir) {
      const entries = await new Promise<any[]>((resolve, reject) => {
        sftp.readdir(remotePath, (err, list) => {
          if (err) return reject(err);
          resolve(list ?? []);
        });
      });

      for (const item of entries) {
        if (item.filename === "." || item.filename === "..") continue;
        const childPath = path.posix.join(remotePath, item.filename);
        await this.removeRecursive(sftp, childPath, depth + 1, maxDepth);
      }

      await new Promise<void>((resolve, reject) => {
        sftp.rmdir(remotePath, (err) => {
          if (err) return reject(err);
          resolve();
        });
      });
    } else {
      await new Promise<void>((resolve, reject) => {
        sftp.unlink(remotePath, (err) => {
          if (err) return reject(err);
          resolve();
        });
      });
    }
  }

  /**
   * 逐级确保远程目录存在（类似 mkdir -p）
   */
  private async ensureDir(sftp: SFTPWrapper, dirPath: string): Promise<void> {
    const normalized = path.posix.normalize(dirPath);
    if (normalized === "/" || normalized === ".") return;

    const parts = normalized.split("/").filter(Boolean);
    let current = "";

    for (const part of parts) {
      current += "/" + part;
      try {
        const stats = await this.statInternal(sftp, current);
        if (typeof stats.isDirectory === "function" && !stats.isDirectory()) {
          throw new Error(`路径冲突: "${current}" 已存在但不是一个目录`);
        }
      } catch (err: any) {
        if (err.message && err.message.includes("路径冲突")) {
          throw err;
        }
        await new Promise<void>((resolve) => {
          sftp.mkdir(current, () => {
            resolve();
          });
        });
      }
    }
  }

  /**
   * 读取远程状态内部封装（跟随软链接，用于 stat / readFile）
   */
  private statInternal(sftp: SFTPWrapper, remotePath: string): Promise<any> {
    return new Promise<any>((resolve, reject) => {
      sftp.stat(remotePath, (err, stats) => {
        if (err) {
          return reject(new Error(`获取远程文件状态失败 (${remotePath}): ${err.message}`));
        }
        resolve(stats);
      });
    });
  }

  /**
   * 读取远程 lstat 内部封装（绝不跟随软链接，专用于 remove 防跨目录删除）
   */
  private lstatInternal(sftp: SFTPWrapper, remotePath: string): Promise<any> {
    if (typeof (sftp as any).lstat !== "function") {
      return this.statInternal(sftp, remotePath);
    }
    return new Promise<any>((resolve, reject) => {
      sftp.lstat(remotePath, (err, stats) => {
        if (err) {
          return reject(new Error(`获取远程链接状态失败 (${remotePath}): ${err.message}`));
        }
        resolve(stats);
      });
    });
  }

  /**
   * 将原始 SFTP 状态转换为领域模型 SFTPItem
   */
  private toSFTPItem(filename: string, attrs: any): SFTPItem {
    const isDir = typeof attrs?.isDirectory === "function" ? attrs.isDirectory() : false;
    const isFile = typeof attrs?.isFile === "function" ? attrs.isFile() : false;
    const isSym = typeof attrs?.isSymbolicLink === "function" ? attrs.isSymbolicLink() : false;

    return {
      name: filename,
      size: attrs?.size ?? 0,
      modifyTime: (attrs?.mtime ?? 0) * 1000,
      accessTime: (attrs?.atime ?? 0) * 1000,
      isDirectory: isDir,
      isFile,
      isSymbolicLink: isSym,
      permissions: formatPermissions(attrs?.mode),
    };
  }
}
