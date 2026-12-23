/**
 * SSH 连接与凭证管理数据模型与 Zod 校验契约
 *
 * @author Ateng
 * @since 2026-10-03
 */

import { z } from "zod";

/**
 * 结构化跳板机 / 堡垒机连接与凭据配置 Schema
 */
export const ProxyJumpOptionsSchema = z.object({
  host: z.string().min(1, "跳板机主机地址不能为空").describe("跳板机主机名或 IP 地址"),
  port: z.number().int().min(1).max(65535).default(22).describe("跳板机 SSH 端口，默认 22"),
  username: z.string().optional().describe("跳板机登录用户名"),
  password: z.string().optional().describe("跳板机登录密码"),
  privateKey: z.string().optional().describe("跳板机专用 PEM 私钥内容、Base64 或本地文件路径"),
  passphrase: z.string().optional().describe("若跳板机私钥受密码保护，提供解密口令"),
});

export type ProxyJumpOptions = z.infer<typeof ProxyJumpOptionsSchema>;

/**
 * 建立 SSH 连接参数 Schema
 */
export const SSHConnectParamsSchema = z.object({
  host: z.string().min(1, "目标主机地址不能为空").optional().describe("目标 Linux 服务器的主机名或 IP 地址"),
  port: z.number().int().min(1).max(65535).default(22).describe("SSH 端口号，默认 22"),
  username: z.string().min(1, "登录用户名不能为空").optional().describe("登录远程主机的用户名"),
  password: z.string().optional().describe("登录密码（可选，优先推荐使用密钥认证）"),
  privateKey: z.string().optional().describe("PEM/OpenSSH 格式的私钥内容，或私钥文件的本地绝对路径"),
  passphrase: z.string().optional().describe("若私钥受密码保护，提供解密口令"),
  sshConfigAlias: z.string().optional().describe("本地 ~/.ssh/config 中配置的 Host 别名（如 prod-server）"),
  proxyJump: z
    .union([z.string(), ProxyJumpOptionsSchema])
    .optional()
    .describe("跳板机别名、连接字符串 (user@bastion:22) 或结构化认证凭据配置"),
  connectionId: z.string().optional().describe("自定义连接标识符，未指定则自动分配唯一 ID"),
  setAsDefault: z.boolean().default(true).describe("是否将该连接设为后续操作的默认活跃连接，默认 true"),
  readyTimeout: z.number().int().positive().optional().describe("建立连接就绪握手超时时间（毫秒），默认 30000"),
  keepaliveInterval: z.number().int().positive().optional().describe("心跳保活检测发送间隔（毫秒），默认 10000"),
  bypassCooldown: z
    .boolean()
    .optional()
    .describe("是否显式跳过该目标主机的熔断冷却期立即发起探活（仅显式 ssh_connect 可用，默认 false）"),
});

export type SSHConnectParams = Omit<
  z.infer<typeof SSHConnectParamsSchema>,
  "port" | "setAsDefault"
> & {
  port?: number;
  setAsDefault?: boolean;
};

/**
 * 关闭 SSH 连接参数 Schema
 */
export const SSHDisconnectParamsSchema = z.object({
  connectionId: z.string().min(1, "连接标识符不能为空").describe("待关闭的 SSH 连接标识符"),
});

export type SSHDisconnectParams = z.infer<typeof SSHDisconnectParamsSchema>;

/**
 * 连接状态信息模型
 */
export const ConnectionInfoSchema = z.object({
  connectionId: z.string().describe("连接唯一标识符"),
  host: z.string().describe("远程主机地址"),
  port: z.number().describe("远程端口"),
  username: z.string().describe("登录用户名"),
  isDefault: z.boolean().describe("是否为当前默认活跃连接"),
  connectedAt: z.string().describe("连接建立时间（ISO 字符串）"),
  lastActiveAt: z.string().describe("最近活跃通信时间（ISO 字符串）"),
});

export type ConnectionInfo = z.infer<typeof ConnectionInfoSchema>;

/**
 * 本地 ~/.ssh/config 静态配置主机项 Schema
 */
export const ConfigHostInfoSchema = z.object({
  alias: z.string().describe("Host 别名"),
  hostName: z.string().optional().describe("目标真实主机名或 IP"),
  user: z.string().optional().describe("配置的登录用户名"),
  port: z.number().optional().describe("配置的 SSH 端口"),
  proxyJump: z.string().optional().describe("配置的跳板机别名或连接配置"),
  status: z
    .enum(["connected", "cooldown", "half_open", "disconnected"])
    .optional()
    .describe("当前连接状态：connected(已连接)、cooldown(熔断冷却中)、half_open(冷却期满待探活)、disconnected(未连接)"),
  connectionId: z.string().optional().describe("若已建立连接，对应的活跃连接 ID"),
  lastError: z.string().optional().describe("若建连失败处于熔断期，记录最近一次失败原因"),
});

export type ConfigHostInfo = z.infer<typeof ConfigHostInfoSchema>;

/**
 * 熔断失败目标主机快照 Schema
 */
export const FailedTargetInfoSchema = z.object({
  targetId: z.string().describe("目标主机标识（别名或 host:port）"),
  failedAt: z.number().describe("失败发生时间戳（毫秒）"),
  cooldownUntil: z.number().describe("冷却期截止时间戳（毫秒）"),
  lastError: z.string().describe("最近一次失败的错误描述"),
  state: z.enum(["open", "half_open"]).describe("熔断器当前状态"),
});

export type FailedTargetInfo = z.infer<typeof FailedTargetInfoSchema>;

/**
 * 统一目标发现结果 Schema
 */
export const SSHListTargetsResultSchema = z.object({
  activeConnections: z.array(ConnectionInfoSchema).describe("当前已连接并鉴权的活跃 SSH 物理链路列表"),
  configuredHosts: z.array(ConfigHostInfoSchema).describe("本地 ~/.ssh/config 中解析到的预设主机配置清单"),
  failedTargets: z.array(FailedTargetInfoSchema).optional().describe("当前处于熔断冷却或半开状态的目标主机列表"),
  totalActive: z.number().describe("活跃连接总数"),
  totalConfigured: z.number().describe("配置主机总数"),
  totalFailed: z.number().optional().describe("处于熔断状态的目标总数"),
});

export type SSHListTargetsResult = z.infer<typeof SSHListTargetsResultSchema>;

