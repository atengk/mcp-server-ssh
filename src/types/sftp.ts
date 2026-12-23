/**
 * SFTP POSIX 文件系统管理数据模型与 Zod 校验契约
 *
 * @author Ateng
 * @since 2026-10-03
 */

import { z } from "zod";

/**
 * 校验必须为以正斜杠开头的 POSIX 绝对路径
 */
const posixAbsolutePathSchema = z
  .string()
  .min(1, "路径不能为空")
  .refine((val) => val.startsWith("/"), {
    message: "远程路径必须为以正斜杠 ('/') 开头的 POSIX 绝对路径",
  });

/**
 * 读取远程文本文件入参 Schema
 */
export const SFTPReadFileParamsSchema = z.object({
  remotePath: posixAbsolutePathSchema.describe("远程文件绝对路径（必须以 '/' 开头）"),
  connectionId: z.string().optional().describe("目标连接标识符，缺省时使用当前默认连接"),
  encoding: z.enum(["utf-8", "ascii"]).default("utf-8").describe("文件文本解码字符集，默认 utf-8"),
  maxBytes: z.number().int().positive().default(524288).describe("最大读取/返回字节数限制，默认 512KB (524288 字节)"),
  startLine: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("可选：按行区间流式读取的起始行号（1-based，可突破整文件 512KB 上限但仍限制单次返回 ≤ maxBytes）"),
  endLine: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("可选：按行区间流式读取的结束行号（1-based，含该行）"),
  tailLines: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("可选：从文件末尾反向流式读取最后 N 行（适合快速查看超大远端日志尾部）"),
});

export type SFTPReadFileParams = z.infer<typeof SFTPReadFileParamsSchema>;
export type SFTPReadFileInputParams = z.input<typeof SFTPReadFileParamsSchema>;

/**
 * 写入远程文本文件入参 Schema
 */
export const SFTPWriteFileParamsSchema = z.object({
  remotePath: posixAbsolutePathSchema.describe("远程文件绝对路径"),
  content: z.string().describe("待写入的文本内容"),
  connectionId: z.string().optional().describe("目标连接标识符，缺省时使用当前默认连接"),
  createDirectories: z.boolean().default(true).describe("当远程父级目录不存在时是否自动递归创建，默认 true"),
});

export type SFTPWriteFileParams = z.infer<typeof SFTPWriteFileParamsSchema>;

/**
 * 浏览远程目录入参 Schema
 */
export const SFTPListDirParamsSchema = z.object({
  remotePath: posixAbsolutePathSchema.describe("待浏览的远程目录绝对路径"),
  connectionId: z.string().optional().describe("目标连接标识符，缺省时使用当前默认连接"),
});

export type SFTPListDirParams = z.infer<typeof SFTPListDirParamsSchema>;

/**
 * 获取远程文件或目录状态入参 Schema
 */
export const SFTPStatParamsSchema = z.object({
  remotePath: posixAbsolutePathSchema.describe("待检查状态的远程路径"),
  connectionId: z.string().optional().describe("目标连接标识符，缺省时使用当前默认连接"),
});

export type SFTPStatParams = z.infer<typeof SFTPStatParamsSchema>;

/**
 * 创建远程目录入参 Schema
 */
export const SFTPMkdirParamsSchema = z.object({
  remotePath: posixAbsolutePathSchema.describe("待创建的远程目录绝对路径"),
  connectionId: z.string().optional().describe("目标连接标识符，缺省时使用当前默认连接"),
  recursive: z.boolean().default(true).describe("是否类似 'mkdir -p' 递归创建上级目录，默认 true"),
});

export type SFTPMkdirParams = z.infer<typeof SFTPMkdirParamsSchema>;

/**
 * 删除远程文件或目录入参 Schema
 */
export const SFTPRemoveParamsSchema = z.object({
  remotePath: posixAbsolutePathSchema.describe("待删除的远程文件或目录绝对路径"),
  connectionId: z.string().optional().describe("目标连接标识符，缺省时使用当前默认连接"),
  recursive: z.boolean().default(false).describe("若为目录且非空，是否级联递归删除，默认 false（防止误删）"),
});

export type SFTPRemoveParams = z.infer<typeof SFTPRemoveParamsSchema>;

/**
 * 本地文件上传到远程入参 Schema
 */
export const SFTPUploadParamsSchema = z.object({
  localPath: z.string().min(1, "本地文件路径不能为空").describe("宿主机本地文件的绝对路径"),
  remotePath: posixAbsolutePathSchema.describe("上传到远程主机的绝对目标路径"),
  connectionId: z.string().optional().describe("目标连接标识符，缺省时使用当前默认连接"),
});

export type SFTPUploadParams = z.infer<typeof SFTPUploadParamsSchema>;

/**
 * 远程文件下载到本地入参 Schema
 */
export const SFTPDownloadParamsSchema = z.object({
  remotePath: posixAbsolutePathSchema.describe("待下载的远程主机文件绝对路径"),
  localPath: z.string().min(1, "本地保存路径不能为空").describe("保存到宿主机本地的绝对路径"),
  connectionId: z.string().optional().describe("目标连接标识符，缺省时使用当前默认连接"),
});

export type SFTPDownloadParams = z.infer<typeof SFTPDownloadParamsSchema>;

/**
 * POSIX 文件与目录元数据模型 Schema
 */
export const SFTPItemSchema = z.object({
  name: z.string().describe("文件或目录名称"),
  size: z.number().describe("字节大小"),
  modifyTime: z.number().describe("最后修改时间戳（毫秒）"),
  accessTime: z.number().describe("最后访问时间戳（毫秒）"),
  isDirectory: z.boolean().describe("是否为目录"),
  isFile: z.boolean().describe("是否为普通文件"),
  isSymbolicLink: z.boolean().describe("是否为符号软链接"),
  permissions: z.string().describe("POSIX 权限字符（例如 rwxr-xr-x 或 0755）"),
});

export type SFTPItem = z.infer<typeof SFTPItemSchema>;

/**
 * 单条文件差异补丁编辑项 Schema
 */
export const SFTPPatchEditItemSchema = z.object({
  targetContent: z.string().min(1, "待替换的原文本块不能为空").describe("待查找并替换的精确目标文本块"),
  replacementContent: z.string().describe("替换后的新文本内容"),
  allowMultiple: z.boolean().default(false).describe("存在多处匹配时是否全部替换，默认 false"),
});

/**
 * 远程文本文件差异补丁更新入参 Schema（支持单块替换、多块原子编辑 edits[] 及 dryRun Diff 预览）
 */
export const SFTPPatchFileParamsSchema = z.object({
  remotePath: posixAbsolutePathSchema.describe("远程文件绝对路径（必须以 '/' 开头）"),
  targetContent: z
    .string()
    .min(1, "待替换的原文本块不能为空")
    .optional()
    .describe("单块替换模式：待在远程文件中寻找并替换的精确目标文本块（与 edits 二选一）"),
  replacementContent: z
    .string()
    .optional()
    .describe("单块替换模式：替换后的新文本内容"),
  allowMultiple: z
    .boolean()
    .default(false)
    .describe("单块替换模式：存在多处匹配时是否全部替换，默认 false（要求唯一匹配以防误伤）"),
  edits: z
    .array(SFTPPatchEditItemSchema)
    .min(1)
    .optional()
    .describe("多块原子替换模式：按序在同一文件内存中执行全部补丁，任意一块未命中则整次事务回滚不写盘"),
  dryRun: z
    .boolean()
    .default(false)
    .describe("是否仅预演补丁并返回变更预览摘要而不实际回写远程文件，默认 false"),
  connectionId: z.string().optional().describe("目标连接标识符，缺省时使用当前默认连接"),
});

export type SFTPPatchFileParams = z.input<typeof SFTPPatchFileParamsSchema>;

/**
 * 远程目录批量流式上传入参 Schema
 */
export const SFTPUploadDirParamsSchema = z.object({
  localPath: z.string().min(1, "本地目录路径不能为空").describe("宿主机本地待上传目录的绝对路径"),
  remotePath: posixAbsolutePathSchema.describe("远程目标解包目录绝对路径（不存在时会自动创建）"),
  excludePatterns: z
    .array(z.string())
    .optional()
    .describe("通配排除规则列表（例如 ['**/node_modules/**', '**/.git/**']），匹配的文件与目录将被忽略不传输"),
  excludeGit: z
    .boolean()
    .default(true)
    .describe("是否默认排除 .git 目录及其子文件，默认 true"),
  useGitignore: z
    .boolean()
    .default(true)
    .describe("是否自动读取待同步目录下的 .gitignore 文件规则并合并至排除清单，默认 true"),
  compress: z
    .boolean()
    .default(true)
    .describe("是否启用 gzip (level 1) 压缩流传输，局域网或虚拟机环境可设为 false 以降低 CPU 开销，默认 true"),
  executablePatterns: z
    .array(z.string())
    .optional()
    .describe("Windows 宿主机上传时额外强制赋予可执行权限 (0o755) 的文件匹配规则列表"),
  connectionId: z.string().optional().describe("目标连接标识符，缺省时使用当前默认连接"),
});

export type SFTPUploadDirParams = z.input<typeof SFTPUploadDirParamsSchema>;

/**
 * 远程目录批量流式下载入参 Schema
 */
export const SFTPDownloadDirParamsSchema = z.object({
  remotePath: posixAbsolutePathSchema.describe("远程待打包下载的目录绝对路径"),
  localPath: z.string().min(1, "本地保存目录不能为空").describe("宿主机本地保存并解压的目标目录绝对路径"),
  excludePatterns: z
    .array(z.string())
    .optional()
    .describe("通配排除规则列表（例如 ['node_modules', '.git', '*.tmp']），匹配的文件与目录将被忽略不下载"),
  useGitignore: z
    .boolean()
    .default(true)
    .describe("是否自动探测远程目录下的 .gitignore 规则并转译为 tar 排除参数，默认 true"),
  compress: z
    .boolean()
    .default(true)
    .describe("是否启用 gzip 压缩流传输，局域网环境下可设为 false 降低远程 CPU 负载，默认 true"),
  connectionId: z.string().optional().describe("目标连接标识符，缺省时使用当前默认连接"),
});

export type SFTPDownloadDirParams = z.input<typeof SFTPDownloadDirParamsSchema>;

