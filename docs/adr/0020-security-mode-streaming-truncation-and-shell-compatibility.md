# 0020. 安全运行模式、流式有界缓冲与 POSIX Shell 兼容演进

## 背景与决策 (Context & Decision)

本决策对 [ADR-0002](./0002-dual-execution-modes.md)（双模命令执行）、[ADR-0003](./0003-safety-guard-and-output-truncation.md)（安全拦截与输出截断）及 [ADR-0011](./0011-zero-leak-sudo-and-unified-tunnel-governance.md)（非交互 Sudo）进行生产级深化与兼容性扩展，以解决代码实查中发现的四大结构性痛点：
1. 生产只读巡检场景缺乏全局只读约束，`Safety Guard` 外部自定义规则尚未接入配置层；
2. `ExecService` 在命令退出前全量累积 stdout/stderr 至内存数组，大输出可触发 Node.js 进程 OOM，且按字节切片会劈裂 UTF-8 多字节字符；
3. `Login Shell Wrapper` 硬编码 `bash -l -c` 导致 Alpine/BusyBox 无 Bash 精简容器直接报错；
4. `params.env` 依赖 SSH 协议层 `AcceptEnv` 在绝大多数默认 `sshd_config` 下被静默丢弃，且 `sudo + cwd` 及无密码 `NOPASSWD` 场景存在组合缺陷。

我们做出如下统一架构决策：
1. **安全运行模式收敛为两档（Security Mode）**：
   - 引入 `MCP_SSH_SECURITY_MODE=readonly|standard`（默认 `standard`），不新增语义重叠的 `permissive` 档位，继续由 `MCP_SSH_ALLOW_DANGEROUS_COMMANDS=true` 唯一管理高危命令逃生门；同时接入 `MCP_SSH_SAFETY_RULES_PATH` 加载外部 JSON 自定义黑/白名单规则；
   - 在 `readonly` 模式下：直接阻断所有远端变更/交互/后台作业/隧道工具（`sftp_write_file`、`sftp_patch_file`、`sftp_mkdir`、`sftp_remove`、`sftp_upload`、`sftp_upload_dir`、`ssh_session_*`、`ssh_job_start`、`ssh_job_kill`、`ssh_job_clean`、`ssh_forward_port`），并对 `ssh_exec` / `ssh_batch_exec` 实施**严格只读命令白名单 + 禁用写元字符（`>`、`>>`、`$(...)`、反引号、`sudo` 及非白名单管道段）**。
2. **恒定内存流式有界缓冲（Output Truncator 演进）**：
   - `ExecService` 废除全量 chunk 累积，改为流式采集阶段实时维持头部 8KB 冻结区 + 尾部 56KB 环形滑动窗口（批量模式为 4KB + 12KB），总内存开销严格恒定 O(maxBytes)，并按 UTF-8 码点边界安全对齐防止多字节字符乱码；`SessionService` 同步引入有界环形缓冲（默认 256KB）与空闲超时销毁。
3. **`Login Shell Wrapper` 的 POSIX 降级（扩展 ADR-0002）**：
   - 按物理连接缓存探测远端 `bash` 可用性：标准 Linux 保持 `bash -l -c` 不变；无 Bash 的 Alpine/BusyBox 环境自动降级为 `sh -l -c`（或 `sh -c`），同步消除 `SystemService` 探针 `&&` 短路问题。
4. **Shell 内联 `env` 导出与 `NOPASSWD` Sudo 修复（扩展 ADR-0011）**：
   - 非 `rawExec` 模式下，`params.env` 经严格合法标识符校验（`/^[A-Za-z_][A-Za-z0-9_]*$/`）后以单引号转义 `export KEY='VAL'` 注入至最终执行 Shell 内部（开启 `sudo` 时置于 `sudo ... -- <shell> -c '...'` 内部以穿透 `sudoers` 的 `env_reset` 策略），审计落盘前强制脱敏敏感键；`rawExec: true` 保持不包裹 Shell，仅透传底层 `execOptions.env`；
   - `sudo: true` 在提供密码（入参或连接密码）时使用 `sudo -S -p '' -- <shell> -c '...'`，未提供密码时允许走 `sudo -n -- <shell> -c '...'` 以原生支持 `NOPASSWD` 免密提权环境，并彻底修正 `sudo + cwd` 与复合命令顺序缺陷。

## 权衡考量 (Considered Options)

- **关于 `readonly` 模式是否一刀切禁用 `ssh_exec`**：完全禁用 `ssh_exec` 虽然实现极简，但会丧失线上排障最刚需的 `journalctl`/`docker logs`/`ps`/`grep` 等只读诊断能力；因此采纳「工具级禁写 + `ssh_exec` 只读命令白名单与写元字符阻断（支持外部规则扩展）」。
- **关于 `env` 注入方式**：沿用 SSH 协议层 `execOptions.env` 虽简洁但在标准 OpenSSH 默认配置下几乎总是静默失效；改为 Shell 内联安全 `export` 需承担标识符校验与审计脱敏责任，但换取了 100% 跨主机可靠性与 `sudo env_reset` 穿透能力。
- **关于 `Security Mode` 档位数量**：放弃 `permissive` 第三档以避免与既有 `MCP_SSH_ALLOW_DANGEROUS_COMMANDS` 产生双轨开关冲突。

## 后果与影响 (Consequences)

- 生产环境具备真正的只读巡检安全档位与零 OOM 风险的流式输出防护；
- 精简 Alpine/BusyBox 容器、免密 `NOPASSWD` Sudo 服务器与带自定义 `env` 的远程命令均开箱可用；
- 严格保留标准 Linux 下原有行为与全部既有工具契约。
