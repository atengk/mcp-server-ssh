# 0018. SSH 主机指纹校验策略（Host Key Policy）

## 背景与决策 (Context & Decision)

底层 `ssh2` 客户端在未显式提供 `hostVerifier` 时默认无条件信任任意远程服务器公钥，导致直连目标主机与 `Jump Host` 跳板链路均存在中间人攻击（MITM）风险。同时，作为已发布至 v1.5.0 的工具，直接一刀切启用严格 `known_hosts` 拒连会破坏大量既有免配置直连用户的升级体验。

我们决定引入完全由服务端规范环境变量管控的 **Host Key Policy (`MCP_SSH_HOST_KEY_POLICY`)** 与 **`MCP_SSH_KNOWN_HOSTS_PATH`**（默认 `~/.ssh/known_hosts`）：
1. **默认档位采用 `warn`（变更硬阻断 + 未知告警放行）**：解析 `known_hosts`（完整支持明文主机名、非标准 `[host]:port`、OpenSSH 哈希主机名 `|1|<salt>|<hash>` 及多公钥算法）；若目标已存在于 `known_hosts` 但服务端下发指纹不匹配，**立即强制阻断连接**；若目标为首次接触的未知主机，放行并向 `stderr` 输出显著指纹告警；
2. **提供四档完整控制**：
   - `strict`：严格校验，未知主机与指纹不匹配均拒绝；
   - `tofu`：首次信任并追加写入 `known_hosts`，后续指纹变更强制阻断；若宿主机文件只读/不可写（如只读挂载容器），退化为当前进程内存级指纹钉扎（Memory Pin）并向 `stderr` 输出显著告警，确保同进程内后续指纹变更仍被阻断；
   - `warn`（默认）：已知主机变更硬阻断，未知主机告警放行；
   - `off`：显式关闭指纹校验（仅限受控内网测试）；
3. **服务端不可覆盖与全跳板覆盖**：该策略严禁通过 `ssh_connect` 等工具入参覆盖（防范 Prompt 注入降级绕过），并同等作用于多跳 `Jump Host`（ProxyJump）链路中的每一跳中继主机与最终目标主机。

## 权衡考量 (Considered Options)

- **默认 `strict`**：安全性最高，但会导致从未执行过 `ssh` 首次握手的自动化容器与存量用户升级后立即建连失败，违背 Minor 版本平滑兼容原则；
- **默认 `tofu`**：首次免中断，但会静默修改宿主机 `~/.ssh/known_hosts` 文件，在多进程并发或只读容器挂载下产生副作用与锁竞争；
- **默认 `warn`（已采纳）**：不静默改写用户文件、不破坏首次直连体验，同时对已纳入 `known_hosts` 的生产主机提供实质性 MITM 篡改硬阻断，并向高合规用户开放一键切换 `strict` / `tofu`。

## 后果与影响 (Consequences)

- 既有环境无感平滑升级，且已知生产主机的公钥篡改将立刻被拦截；
- 生产高安全环境只需设置 `MCP_SSH_HOST_KEY_POLICY=strict`（或预挂载 `known_hosts`）即可达到零信任主机鉴权基线；
- 实现层需内置纯 Node.js 原生 `known_hosts` 解析器（含 HMAC-SHA1 哈希匹配与内存钉扎表），维持零新增重型三方依赖。
