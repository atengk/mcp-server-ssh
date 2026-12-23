/**
 * SFTP POSIX 远程文件系统与流式目录传输工具注册模块
 *
 * @author Ateng
 * @since 2026-12-23
 */

import {
  SFTPDownloadDirParamsSchema,
  SFTPDownloadParamsSchema,
  SFTPListDirParamsSchema,
  SFTPMkdirParamsSchema,
  SFTPPatchFileParamsSchema,
  SFTPReadFileParamsSchema,
  SFTPRemoveParamsSchema,
  SFTPStatParamsSchema,
  SFTPUploadDirParamsSchema,
  SFTPUploadParamsSchema,
  SFTPWriteFileParamsSchema,
} from "../types/sftp.js";
import {
  createProgressForwarder,
  errorToolResult,
  jsonToolResult,
  registerManagedTool,
  type ToolRegistrationContext,
} from "./context.js";

/**
 * 注册全部 11 项 SFTP 文件与目录工具
 */
export function registerSftpTools(ctx: ToolRegistrationContext): void {
  // 1. 读取远程文本文件（支持全量/行区间/大文件尾部流式读取）
  registerManagedTool(ctx, {
    name: "sftp_read_file",
    description:
      "读取远程主机文本文件内容（全量读取限制 512KB 防爆；支持 startLine/endLine 与 tailLines 流式分段读取超大日志）",
    inputSchema: SFTPReadFileParamsSchema.shape,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    handler: async (params) => {
      try {
        return jsonToolResult(await ctx.sftpService.readFile(params));
      } catch (error) {
        return errorToolResult("读取远程文件失败", error);
      }
    },
  });

  // 2. 写入远程文本文件
  registerManagedTool(ctx, {
    name: "sftp_write_file",
    description: "写入并覆盖远程主机文本文件（支持自动递归创建父级目录）",
    inputSchema: SFTPWriteFileParamsSchema.shape,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    handler: async (params) => {
      try {
        return jsonToolResult(await ctx.sftpService.writeFile(params));
      } catch (error) {
        return errorToolResult("写入远程文件失败", error);
      }
    },
  });

  // 3. 浏览远程目录
  registerManagedTool(ctx, {
    name: "sftp_list_dir",
    description: "列出远程目录下的文件与子目录元数据列表",
    inputSchema: SFTPListDirParamsSchema.shape,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    handler: async (params) => {
      try {
        return jsonToolResult(await ctx.sftpService.listDir(params));
      } catch (error) {
        return errorToolResult("浏览远程目录失败", error);
      }
    },
  });

  // 4. 获取远程文件/目录状态
  registerManagedTool(ctx, {
    name: "sftp_stat",
    description: "获取远程文件或目录的 POSIX 详细元数据信息",
    inputSchema: SFTPStatParamsSchema.shape,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    handler: async (params) => {
      try {
        return jsonToolResult(await ctx.sftpService.stat(params));
      } catch (error) {
        return errorToolResult("获取文件元数据失败", error);
      }
    },
  });

  // 5. 创建远程目录
  registerManagedTool(ctx, {
    name: "sftp_mkdir",
    description: "在远程主机上创建目录（默认类似 mkdir -p 递归创建上级目录）",
    inputSchema: SFTPMkdirParamsSchema.shape,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    handler: async (params) => {
      try {
        return jsonToolResult(await ctx.sftpService.mkdir(params));
      } catch (error) {
        return errorToolResult("创建远程目录失败", error);
      }
    },
  });

  // 6. 删除远程文件或目录
  registerManagedTool(ctx, {
    name: "sftp_remove",
    description: "删除远程文件或目录（支持非空目录递归级联删除，内置 lstat 防软链接误删与关键系统路径保护）",
    inputSchema: SFTPRemoveParamsSchema.shape,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    handler: async (params) => {
      try {
        return jsonToolResult(await ctx.sftpService.remove(params));
      } catch (error) {
        return errorToolResult("删除远程路径失败", error);
      }
    },
  });

  // 7. 上传本地文件
  registerManagedTool(ctx, {
    name: "sftp_upload",
    description: "将宿主机本地文件快速上传至远程目标主机",
    inputSchema: SFTPUploadParamsSchema.shape,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    handler: async (params) => {
      try {
        return jsonToolResult(await ctx.sftpService.upload(params));
      } catch (error) {
        return errorToolResult("上传文件失败", error);
      }
    },
  });

  // 8. 下载远程文件
  registerManagedTool(ctx, {
    name: "sftp_download",
    description: "将远程主机上的文件快速下载到宿主机本地指定路径",
    inputSchema: SFTPDownloadParamsSchema.shape,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    handler: async (params) => {
      try {
        return jsonToolResult(await ctx.sftpService.download(params));
      } catch (error) {
        return errorToolResult("下载文件失败", error);
      }
    },
  });

  // 9. 远程文本文件差异补丁
  registerManagedTool(ctx, {
    name: "sftp_patch_file",
    description:
      "对远程大文本文件实施精准锚点文本块原子化替换（支持多块 edits[] 与 dryRun Diff 预览），杜绝整文件覆写与行号漂移风险",
    inputSchema: SFTPPatchFileParamsSchema.shape,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    handler: async (params) => {
      try {
        return jsonToolResult(await ctx.sftpService.patchFile(params));
      } catch (error) {
        return errorToolResult("执行文件差异补丁失败", error);
      }
    },
  });

  // 10. 远程目录批量流式上传
  registerManagedTool(ctx, {
    name: "sftp_upload_dir",
    description:
      "基于纯 JS 内存流式 Tar 架构将宿主机本地整个目录树批量打包上传至远程主机并解压",
    inputSchema: SFTPUploadDirParamsSchema.shape,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    handler: async (params, extra) => {
      try {
        return jsonToolResult(
          await ctx.sftpService.uploadDir(params, {
            onProgress: createProgressForwarder(extra),
          })
        );
      } catch (error) {
        return errorToolResult("流式上传目录失败", error);
      }
    },
  });

  // 11. 远程目录批量流式下载
  registerManagedTool(ctx, {
    name: "sftp_download_dir",
    description: "基于纯 JS 流式 Tar 架构将远程目录打包并流式下载解压至宿主机本地（内置防 Tar Slip 越界保护）",
    inputSchema: SFTPDownloadDirParamsSchema.shape,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    handler: async (params, extra) => {
      try {
        return jsonToolResult(
          await ctx.sftpService.downloadDir(params, {
            onProgress: createProgressForwarder(extra),
          })
        );
      } catch (error) {
        return errorToolResult("流式下载目录失败", error);
      }
    },
  });
}
