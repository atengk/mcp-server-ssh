/**
 * CLI 终端帮助文档格式化器
 *
 * @author Ateng
 * @since 2026-10-14
 */

import { SERVICE_VERSION } from "./version.js";
export { SERVICE_VERSION };

/**
 * 生成并格式化完整的 CLI 帮助文档
 *
 * @return 帮助手册文本内容
 */
export function getHelpText(): string {
  return `
mcp-server-ssh v${SERVICE_VERSION}
基于 OpenSSH 协议连接并操控远程 Linux/Unix 系统的 Model Context Protocol (MCP) 服务

使用方式:
  mcp-server-ssh [选项]
  mcp-server-ssh <子命令>

子命令 (Subcommands):
  doctor          运行四维全景自检排障套件 (等价于 --doctor)
  version         显示当前版本号 (等价于 --version / -v)
  help            显示帮助手册 (等价于 --help / -h)

命令选项 (Options):
  -h, --help      显示帮助文档并立即退出
  -v, --version   显示当前版本号并立即退出
  --doctor        运行四维全景自检排障套件 (环境、凭据、网络与目标连通性)
  --server-name <name>          自定义服务唯一名称标识 (默认: "mcp-server-ssh")
  --server-instructions <text>  注入系统级服务引导提示指示上下文 (大模型初始化即读)

传输承载模式 (Transport Modes):
  stdio (默认)     通过进程标准输入输出管道交换 JSON-RPC 消息 (适用于 Claude Desktop, Cursor 等本地宿主)
  sse              启动轻量 HTTP SSE 长轮询网络服务 (/sse + /message，通过 MCP_SSH_TRANSPORT=sse 激活)
  streamable-http  启动标准 MCP Streamable HTTP 服务 (/mcp，仅 Header Bearer 鉴权，通过 MCP_SSH_TRANSPORT=streamable-http 激活)

核心规范环境变量 (Canonical Environment Variables, 100% 遵守 MCP_SSH_* 命名空间):
  MCP_SSH_HOST                  预建连目标主机名或 IP 地址
  MCP_SSH_PORT                  预建连目标 SSH 端口 (默认: 22)
  MCP_SSH_USER                  预建连登录用户名 (缺省时自动使用本地当前系统登录名)
  MCP_SSH_PASSWORD              预建连明文密码
  MCP_SSH_PRIVATE_KEY_PATH      预建连本地私钥文件绝对路径
  MCP_SSH_PRIVATE_KEY           预建连 PEM 私钥文本 (支持包含 \\n)
  MCP_SSH_PRIVATE_KEY_BASE64    预建连 Base64 编码私钥字符串
  MCP_SSH_KEY_PASSPHRASE        预建连私钥解密密码口令
  MCP_SSH_CONFIG_ALIAS          预建连匹配的 ~/.ssh/config 别名
  MCP_SSH_SERVER_NAME           自定义服务唯一标识名 (默认: "mcp-server-ssh")
  MCP_SSH_SERVER_INSTRUCTIONS   大模型系统级引导提示指示说明上下文
  MCP_SSH_TRANSPORT             传输承载模式: "stdio" | "sse" | "streamable-http" (默认: "stdio")
  MCP_SSH_SERVER_HOST           网络模式下的监听地址 (默认: "127.0.0.1"，非回环强制要求配置 Token)
  MCP_SSH_SERVER_PORT           网络模式下的监听端口 (默认: 8000)
  MCP_SSH_AUTH_TOKEN            网络传输模式强身份鉴权令牌 (/mcp 强制 Header Bearer，/sse 支持 Header+Query)
  MCP_SSH_ALLOWED_ORIGINS       CORS 跨域请求来源 Origin 白名单 (逗号分隔，废除通配符 *)
  MCP_SSH_ALLOWED_TARGETS       出站目标、跳板机与隧道远端白名单列表 (支持 IP、CIDR 网段、域名通配符及端口约束)
  MCP_SSH_DISABLE_DYNAMIC_CONNECT 严格布尔值 ("true" | "false")，是否彻底禁用动态建连
  MCP_SSH_HOST_KEY_POLICY       SSH 主机指纹校验策略: "strict" | "tofu" | "warn" | "off" (默认: "warn")
  MCP_SSH_KNOWN_HOSTS_PATH      自定义 OpenSSH known_hosts 文件路径 (默认: ~/.ssh/known_hosts)
  MCP_SSH_SECURITY_MODE         全局安全运行模式: "standard" | "readonly" (默认: "standard")
  MCP_SSH_SAFETY_RULES_PATH     外部自定义安全规则 JSON 文件路径 (支持追加黑名单/白名单/只读白名单命令)
  MCP_SSH_LOCAL_ROOTS           宿主机本地路径沙箱允许根目录白名单 (逗号分隔；网络模式未配置默认禁用宿主机文件传输)
  MCP_SSH_TUNNEL_ALLOW_NON_LOOPBACK 严格布尔值 ("true" | "false")，是否允许隧道绑定非回环地址 (默认: false)
  MCP_SSH_MAX_CONNECTIONS       连接池最大活跃连接数上限 (默认: 50)
  MCP_SSH_CONNECTION_IDLE_TIMEOUT_MS 非默认连接空闲自动回收超时毫秒数 (默认: 0 关闭)
  MCP_SSH_HTTP_MAX_SESSIONS     HTTP/SSE 最大并发活跃客户端会话数上限 (默认: 50)
  MCP_SSH_HTTP_MAX_BODY_BYTES   HTTP/SSE 单次请求体最大字节上限 (默认: 4194304 即 4MB)
  MCP_SSH_PROXY_HOST            ProxyJump 堡垒机/跳板机穿透主机名或 IP
  MCP_SSH_PROXY_PORT            ProxyJump 跳板机 SSH 端口 (默认: 22)
  MCP_SSH_PROXY_USER            ProxyJump 跳板机认证用户名
  MCP_SSH_PROXY_PASSWORD        ProxyJump 跳板机认证密码
  MCP_SSH_PROXY_PRIVATE_KEY_BASE64 ProxyJump 跳板机专用私钥 (Base64 编码)
  MCP_SSH_PROXY_KEY_PASSPHRASE  ProxyJump 跳板机私钥解密口令
  MCP_SSH_TUNNEL_TYPE           预建隧道模式: "local" | "remote" | "socks5" (默认: "local")
  MCP_SSH_TUNNEL_LOCAL_PORT     预建隧道本地监听端口 (0 为自动分配，socks5 默认: 1080)
  MCP_SSH_TUNNEL_REMOTE_HOST    预建隧道远端目标服务地址 (默认: "127.0.0.1")
  MCP_SSH_TUNNEL_REMOTE_PORT    预建隧道远端目标服务端口 (local/remote 必填)
  MCP_SSH_TUNNEL_LOCAL_HOST     预建隧道本地网卡地址 (默认: "127.0.0.1")
  MCP_SSH_TUNNEL_IDLE_TIMEOUT   预建隧道空闲超时秒数 (默认: 0，长驻不超时)
  MCP_SSH_TIMEOUT               连接就绪超时毫秒数 (默认: 30000)
  MCP_SSH_KEEP_ALIVE_INTERVAL   心跳保活探测间隔毫秒数 (默认: 10000)
  MCP_SSH_ALLOW_DANGEROUS_COMMANDS 严格布尔值 ("true" | "false")，是否放行危险命令 (默认: false)
  MCP_SSH_AUDIT_ENABLED         是否启用安全审计 ("true" | "false"，配置路径时自动推导)
  MCP_SSH_AUDIT_LOG_PATH        审计日志物理存储文件路径 (留空时输出至 stderr)
  MCP_SSH_AUDIT_MAX_SIZE_MB     单日志文件轮转大小上限 MB (默认: 10)
  MCP_SSH_AUDIT_MAX_FILES       保留的历史切分备份文件数量 (默认: 5)
  MCP_SSH_AUDIT_STRICT          是否启用严格审计熔断 ("true" | "false"，默认: false 柔性降级)

内置 MCP 工具能力矩阵 (共 31 项原子工具，均附带 MCP Tool Annotations):
  - 核心执行: ssh_exec (无状态执行与 Sudo 提权), ssh_batch_exec (多主机集群并发/串行调度), ssh_ping (心跳探测)
  - 连接治理: ssh_connect, ssh_disconnect, ssh_list_targets (统一目标发现)
  - 交互终端: ssh_session_start, ssh_session_send (含 expectPattern), ssh_session_close
  - 文件传输: sftp_read_file (支持行区间/尾部流读), sftp_write_file, sftp_upload, sftp_download,
              sftp_upload_dir (Tar流式+排除过滤), sftp_download_dir (防 Tar Slip), sftp_patch_file (多块/dryRun)
  - 端口转发: ssh_forward_port (统摄 local / remote / SOCKS5 动态代理), ssh_tunnel_list, ssh_tunnel_close
  - 后台作业: ssh_job_start (用户态脱机解耦), ssh_job_status, ssh_job_logs, ssh_job_kill, ssh_job_clean
  - 系统诊断: ssh_system_info (硬件/架构/内存/负载/监听端口只读巡检)

快速上手示例:
  # 查看帮助与排障诊断 (支持标志与子命令)
  $ npx @atengk/mcp-server-ssh --help
  $ npx @atengk/mcp-server-ssh doctor
  $ npx @atengk/mcp-server-ssh version

  # 作为默认连接预启动
  $ MCP_SSH_HOST=192.168.1.100 MCP_SSH_USER=ubuntu npx @atengk/mcp-server-ssh
`.trim();
}
