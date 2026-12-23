# 0019. 流式 HTTP 传输演进、网络会话级隔离与本地路径沙箱

## 背景与决策 (Context & Decision)

在 [ADR-0017](./0017-sse-auth-binding-defense-and-surface-hardening.md) 完成基础 SSE 鉴权与暴露熔断后，代码实查暴露出网络部署模式下三类深层结构性风险与演进需求：
1. MCP 生态正由传统 SSE（`/sse` + `/message`）转向标准 **Streamable HTTP**（单一 `/mcp` 端点），且传统 `/sse` 为兼容 `EventSource` 允许 URL `?token=` 易在反代访问日志中泄露凭据；
2. 当前网络模式下所有客户端共用全局 `ConnectionPool` 与 `TunnelService`，客户端 A 的 `ssh_connect(setAsDefault: true)` 会劫持客户端 B 的 `Default Connection`，并产生动态连接凭据与僵尸隧道的跨会话串扰；
3. SFTP 宿主机文件传输工具（`sftp_upload`、`sftp_download`、`sftp_upload_dir`、`sftp_download_dir`）无宿主机目录边界约束，在网络暴露场景下可直接读写服务端宿主机任意文件。

据此我们做出如下分层防线架构决策：
1. **传输协议严格三选一与鉴权收紧**：
   - 升级 `@modelcontextprotocol/sdk` 至 1.x 最新版，将 `MCP_SSH_TRANSPORT` 扩展为 `stdio | sse | streamable-http`；
   - `streamable-http` 仅暴露 `/mcp`、`/health`、`/ping`（不连带暴露旧 `/sse` 以最小化攻击面），并**强制仅接受 `Authorization: Bearer <token>` 请求头鉴权（禁用 `?token=` 查询参数）**；传统 `sse` 保持完全向后兼容；
   - 统一加固 HTTP 层资源边界：施加最大并发网络会话上限、单请求体体积上限（如 4MB）及长连接保活。
2. **网络会话级隔离（Session-Scoped Isolation）**：
   - 网络传输模式采用混合隔离模型：启动期预建连（`MCP_SSH_HOST` / `MCP_SSH_PRECONNECT_TARGETS`）作为共享基础连接供已鉴权会话复用（保持与 `stdio` 一致的 `sudo` 体验）；
   - 每个客户端会话独立维护自己的 `Default Connection` 路由指针，且通过 `ssh_connect` 动态建连的 `Connection`、创建的 `Session`（PTY）与 `SSH Tunnel` 严格限定为当前会话私有并在会话关闭时级联销毁；远端 `Detached Background Job` 保持脱机语义不受会话断开影响。
3. **分层本地路径沙箱（Local Path Sandbox）与隧道对称收敛**：
   - 引入规范环境变量 `MCP_SSH_LOCAL_ROOTS`（逗号分隔宿主机允许根目录列表，基于 `realpath` 校验防范软链接逃逸）；`stdio` 模式未配置时默认不限制以保持向后兼容，**网络暴露模式（`sse` / `streamable-http`）未显式配置 `MCP_SSH_LOCAL_ROOTS` 时默认 Fail-Closed 禁用全部 4 个宿主机文件传输工具**；
   - `ssh_batch_exec` 按需建连与 `ssh_forward_port`（含 `-L`、`-R` 与 SOCKS5 动态转发目标）统一接入 `Target Allowlist` 与 `MCP_SSH_DISABLE_DYNAMIC_CONNECT`；未开启 `MCP_SSH_TUNNEL_ALLOW_NON_LOOPBACK=true` 时，`-L`/`-D` 限制 `localHost` 仅回环，`-R` 对称限制 `localHost` 与 `remoteHost` 均仅回环以防反向 SSRF。

## 权衡考量 (Considered Options)

- **关于网络多会话连接池模型**：完全独立池（每会话重做全量 SSH 握手，开销高）vs 全局共享池（存在默认路由劫持与动态凭据串扰）vs 混合隔离模型（已采纳：共享静态预连 + 私有动态连接/路由/PTY/隧道）。
- **关于 HTTP 传输暴露形态**：单端点双挂 `/mcp` + `/sse` vs `MCP_SSH_TRANSPORT` 严格三选一（已采纳：符合 [ADR-0012](./0012-strict-environment-variable-governance.md) 显式配置守卫，避免新部署无意暴露旧版带 Query Token 的 `/sse` 端点）。
- **关于网络模式本地文件工具默认行为**：默认全放行 vs 默认 Fail-Closed 禁用到显式声明 `MCP_SSH_LOCAL_ROOTS`（已采纳：网络部署场景下宿主机文件系统暴露风险极高，必须默认安全收敛）。

## 后果与影响 (Consequences)

- 现代 MCP 客户端可无缝接入标准 `/mcp` 端点并彻底消除 URL 凭据日志泄露风险；
- Docker/K8s 多客户端共享部署消除会话串扰与宿主机任意文件读写暴露面；
- 升级后在 `sse` 模式下依赖宿主机文件传输（`sftp_upload`/`download` 等）的部署需显式声明 `MCP_SSH_LOCAL_ROOTS` 白名单目录。
