# SSH MCP 领域模型与统一语言 (SSH MCP Context)

本领域上下文定义了通过 Model Context Protocol (MCP) 建立与操控远程 Linux/Unix 系统的核心概念与通用语言，旨在确保所有设计、代码符号与 Agent 交互使用一致的术语。

## 统一领域语言 (Language)

### 连接与会话 (Connections & Sessions)

**Connection (连接)**:
MCP 服务端与目标 Linux/Unix 主机之间已建立并完成身份鉴权的单个持久 SSH 客户端网络链路。
_Avoid_: Session (会话), Socket (套接字), Tunnel (隧道)

**Default Connection (默认连接)**:
当前被指定为活跃接收通道的 Connection；当调用命令或文件工具未显式指定目标标识时，所有操作均自动路由至此连接。
_Avoid_: Primary Connection (主连接), Global Connection (全局连接)

**Session (交互终端会话)**:
在某个特定 Connection 内部启动的常驻交互式伪终端（PTY）Shell 进程，支持跨多次输入维持工作目录、环境变量及命令连续性。
_Avoid_: Connection (连接), Channel (通道), Terminal Window (终端窗口)

**Channel (通道)**:
在单个 SSH Connection 内部多路复用划分的独立逻辑数据流，分别专用于单次 Exec 执行、SFTP 子系统或 PTY 终端。
_Avoid_: Thread (线程), Process (进程), Pipe (管道)

**Jump Host (跳板机 / 堡垒机)**:
处于网络边界、用于建立中继中转以代理转发底层物理网络连接（ProxyJump）的中间 SSH 服务器，属于物理基础设施拓扑概念；生命周期与物理连接建连同步。
_Avoid_: Gateway (网关), Proxy (通用代理), Router (路由器), Tunnel (与会话级端口转发隧道混淆)

### 命令与安全防护 (Execution & Safety)

**Safety Guard (安全拦截引擎)**:
在命令下发至远程系统前执行前置模式匹配与语义校验的防御组件，用于拦截可能导致系统毁灭的高危操作。
_Avoid_: Firewall (防火墙), Sanitizer (净化器), Validator (通用校验器)

**Output Truncator (输出截断器)**:
负责在命令输出流采集阶段实施恒定内存有界截断与 ANSI 净化的流处理器，在超出 Token 安全阈值时按 UTF-8 字符边界安全保留头尾关键上下文并注入元数据说明。
_Avoid_: Logger (日志记录器), Formatter (格式化器), Filter (过滤器), Full Buffer (全量内存缓存)

**Login Shell Wrapper (登录 Shell 包装器)**:
为避免非登录非交互式环境缺失 PATH 与环境变量，优先封装在登录 Bash（`bash -l -c`）并在无 Bash 的精简容器环境中自动降级为 POSIX `sh` 执行的机制。
_Avoid_: Shell Script (Shell 脚本), Subshell (子 Shell)

### 文件系统 (Filesystem)

**Remote Path (远程路径)**:
目标 Linux 系统文件系统上的绝对路径，统一采用标准 POSIX 正斜杠规范（如 `/var/log`）。
_Avoid_: File Path (模糊的文件路径), Windows Path (Windows 反斜杠路径), URI

**SFTP Subsystem (SFTP 子系统)**:
运行于 SSH 协议通道内部的标准安全文件传输子协议服务，负责提供原子化的 POSIX 文件读写、属性查询与目录遍历能力。
_Avoid_: FTP (普通文件传输协议), SCP (已废弃的安全复制协议), WebDAV

### 分发与生态接入 (Distribution & Ecosystem)

**Scoped Package (作用域包)**:
专指在 NPM 官方公共注册表下以 `@atengk/` 命名空间为前缀的唯一发布包名（`@atengk/mcp-server-ssh`），确立组织唯一所有权并防范供应链混淆。
_Avoid_: Global Unscoped Package (无作用域全局包), Bare Package

**NPM Registry (分发注册表)**:
全球 Node.js 官方公共软件包索引与存储服务，允许任何 AI 客户端通过 `npx` 零依赖即开即用拉取 MCP 独立 Bundle。
_Avoid_: Private Mirror (私有镜像), Code Repository (代码仓库)

**MCP Catalog (生态目录 / 市场)**:
官方及开源社区设立的公开索引清单与插件发现平台（如 PulseMCP、Glama、Awesome MCP Servers 及官方 Servers 目录），用于使全球开发者在 AI 工具箱中一键发现与安装。
_Avoid_: App Store (移动应用商店), Extension Marketplace (扩展市场)

**Distribution Matrix (分发矩阵)**:
由 NPM 独立二进制包、GitHub Releases 语义化版本源码与各大 MCP Catalog 索引收录构成的三位一体立体分发触达网络。
_Avoid_: Single Channel (单一渠道)

### 传输协议与云原生部署 (Transport & Containerization)

**Transport Mode (传输模式)**:
MCP 服务端与 AI 客户端之间进行 JSON-RPC 消息交换的底层通信协议承载形态。本项目支持进程间标准输入输出管道 (`stdio`)、传统事件流 (`sse`) 与流式 HTTP (`streamable-http`) 三种模式。
_Avoid_: Protocol (协议混称), Communication Method (通信方式)

**SSE Endpoint (SSE 网络端点)**:
在 `sse` 传输模式下，轻量 HTTP 服务对外暴露的标准接口，专指用于建立长轮询事件流的 `/sse` 路由与用于接收客户端 JSON-RPC 消息的 `/message` 路由。
_Avoid_: HTTP API, Webhook, REST Route

**Streamable HTTP Endpoint (流式 HTTP 端点)**:
在 `streamable-http` 传输模式下对外暴露的单一 `/mcp` 标准接口，支持客户端经由标准 HTTP 双向收发与流式升级 JSON-RPC 会话消息。
_Avoid_: REST API, Legacy SSE, Webhook

**Session-Scoped Isolation (网络会话级隔离)**:
在网络传输模式下允许共享静态预建连的同时，将各客户端会话的默认连接指针、动态建连、交互终端会话与端口转发隧道严格按会话隔离并在断连时级联回收的资源边界机制。
_Avoid_: Global Pool (全局共享池), Multi-Tenancy (广义多租户), Shared Context

**Canonical Environment Variable (标准规范环境变量)**:
遵循 12-Factor App 体系、以 `MCP_SSH_*` 为唯一官方命名空间的一等公民环境变量，彻底剔除历史别名与模糊降级，具备排他性解析权与强类型校验约束。
_Avoid_: Raw Env, Config Key, Config Flag, Legacy Alias (废弃别名)

**Strict Configuration Guard (严格配置守卫)**:
对输入环境变量实施严格字面量判定与单命名空间收敛的校验中枢，彻底禁止宽松类型推断（如将 `"yes"`/`"1"` 自动转为布尔），对非标输入实施立即熔断，并对非 `MCP_SSH_*` 外部变量执行静默忽略。
_Avoid_: Loose Converter (宽松转换器), Permissive Parser (宽容解析器), Fuzzy Config (模糊配置)

**Pre-connection (预连接)**:
在 MCP 服务初始化启动阶段，依据规范环境变量（`MCP_SSH_*`）自动建立并指定为默认活跃通道的 SSH 物理连接机制。
_Avoid_: Auto Connect (模糊的自动建连), Static Connection (静态连接)

**Pre-configured Tunnel (预建隧道)**:
在 MCP 服务初始化启动阶段，依据 12-Factor 规范环境变量（`MCP_SSH_TUNNEL_*`）伴随默认主机自动拉起并长驻运行的本地端口转发或 SOCKS5 代理隧道机制。
_Avoid_: Static Tunnel (静态隧道), Dynamic Forwarding (混淆纯运行时动态转发)

**Structured ProxyJump (结构化跳板机配置)**:
将跳板机主机名、端口与专用鉴权凭据（独立用户、密码或私钥）封装为强类型对象的跳板机配置模式，以区别于非结构化的单行连接字符串。
_Avoid_: Proxy String, Raw Proxy

**Health Probe (健康检查探针)**:
在 `sse` 传输模式下由 HTTP 服务在 `/health` 暴露的轻量无状态检测端点，供 Docker、K8s 或负载均衡器探测服务就绪（Readiness）与存活（Liveness）状态。
_Avoid_: Ping, Heartbeat Endpoint, Status Page

**SSE Auth Token (HTTP/SSE 身份鉴权令牌)**:
在网络传输模式下用于对入站 HTTP 请求实施常数时间强身份校验的共享安全凭证；`streamable-http` (`/mcp`) 强制仅接受请求头 Bearer 认证，传统 `sse` 兼容保留 Query 参数兜底。
_Avoid_: API Key, Password, Session Cookie

**Loopback Binding (回环地址绑定)**:
将网络服务默认监听地址严格限定为 `127.0.0.1`，仅对宿主机本地可达以规避内网/公网未授权探测的安全基线机制。
_Avoid_: Localhost, Local Binding, Internal Host

**Fail-Closed Binding (暴露强制熔断)**:
在网络服务绑定非回环地址（如 `0.0.0.0`）且未配置有效鉴权令牌时，系统坚决拒绝启动并立即退出进程的硬阻断机制。
_Avoid_: Permissive Startup, Warning Fallback

**Target Allowlist (目标主机白名单)**:
约束动态建连（`ssh_connect` 与批量按需建连）、多跳 `Jump Host` 及端口转发隧道远端目标仅允许指向指定 IP、CIDR 网段或合法域名通配符的访问控制规则。
_Avoid_: Host Blacklist, Target Filter

**Origin Whitelist (来源跨域白名单)**:
用于废除通配符 `*` 并精确比对入站浏览器请求来源以防御跨站攻击（CSRF / DNS Rebinding）的 CORS 安全配置。
_Avoid_: Permissive CORS, Wildcard Origin

### 开源工程与持续集成规范 (Open Source Engineering & CI/CD)

**Semantic PR Title (语义化 PR 标题)**:
在 GitHub Pull Request 提交时强制遵循 Conventional Commits 规范的标题格式（`<type>(<scope>): <subject>`），用于自动化流水线提取版本更新日志并保障代码审查意图清晰。
_Avoid_: Loose PR Title (松散 PR 标题), Freeform PR Name

**GitHub Container Registry (GHCR 容器镜像源)**:
由 GitHub 官方托管的高性能 OCI 兼容容器镜像注册表（`ghcr.io`），用于自动分发多架构 Docker 镜像，具备与 GitHub 仓库权限原生集成与无缝免密拉取特性。
_Avoid_: Private Mirror (私有镜像), Generic Hub

**Conventional Changelog Engine (规范化变更日志引擎)**:
基于标准化提交历史与语义化标签自动抓取、过滤并分类生成发布说明的工具或规则体系（如 git-cliff 与 GitHub Actions 发布工作流）。
_Avoid_: Manual Changelog (纯手写日志), Random Commit Log

**Pre-built Container Image (预构建容器镜像)**:
由 GitHub Actions CI/CD 流水线在发版时自动编译、测试并推送至 GHCR 的开箱即用多架构 OCI 镜像制品，终端用户无需克隆本地源码及安装编译工具链即可单文件直接拉起。
_Avoid_: Source Build (本地源码构建), Dynamic Image

**Container Tag Hierarchy (容器镜像标签分层体系)**:
指 GHCR 多架构镜像在语义化发布时，自动维护的 `{{major}}` (如 `1`)、`{{major}}.{{minor}}` (如 `1.2`)、`{{version}}` (如 `1.2.4`) 与 `latest` 四级递进浮动指针架构，支持用户按需锁定不同粒度的兼容性与补丁级别。
_Avoid_: Flat Tagging (扁平无分级标签), Static Tag (固定单标签)

**Registry Hygiene (制品纯净性治理)**:
在容器镜像构建中显式禁用 SLSA Provenance 与 SBOM Attestation 附属层（`provenance: false` 与 `sbom: false`），消除 GHCR 列表中的 `unknown/unknown` 幽灵架构层并保障边缘节点与各类 Docker 引擎极致兼容性的工程策略。
_Avoid_: Phantom Arch (幽灵架构), Attestation Pollution (凭证层污染)

### 高级网络与杀手级扩展 (Advanced Networking & Killer Capabilities)

**Target Discovery (统一目标发现)**:
将已建立活跃连接列表与本机 `~/.ssh/config` 静态预设主机别名聚合输出为统一目标视图的元数据发现机制。
_Avoid_: Host Scanner (主机扫描器), Endpoint Enum

**Streaming Tar Transfer (流式 Tar 打包传输)**:
利用纯 JavaScript 内存流结合远程 Linux `tar` 管道实现目录树级双向高速批量归档传输的机制，彻底规避逐文件 SFTP 往返延迟。
_Avoid_: File-by-file Copy (逐文件拷贝), SCP Recursive

**SSH Tunnel (SSH 端口转发隧道)**:
在已建立鉴权的物理 SSH 连接内部按需动态开辟的数据多路复用通道，涵盖本地正向转发（-L）、远程反向转发（-R）与动态 SOCKS5 代理（-D），属于会话级微服务转发链路；具备空闲超时自动熔断与物理断连级联回收生命周期。
_Avoid_: Jump Host (跳板机混淆), ProxyJump (跳板中继混淆), VPN (虚拟专用网), Port Mapping (非受管端口映射)

**System Diagnostic Probe (系统巡检探针)**:
通过无侵入式只读探针一次性采集目标 Linux 主机硬件架构、内核、负载、内存、磁盘与关键监听状态的轻量结构化体检服务。
_Avoid_: Agent Daemon (专有监控守护进程), Telemetry SDK

**Remote File Patching (远程差异补丁)**:
基于文本块锚点匹配或统一 Diff 算法对远程大文本文件实施局部原子化更新的机制，避免全量文件反复覆写传输。
_Avoid_: Full File Overwrite (全量文件覆写), Blind In-place Edit

**Expect Pattern (提示符模式探测)**:
在交互式 PTY 终端会话流中通过正则模式主动检测 Shell 提示符或预期输出以实现即刻响应的事件驱动等待机制。
_Avoid_: Fixed Sleep (固定硬等休眠), Busy Wait (忙轮询等待)

**Detached Background Job (脱机后台作业)**:
在远程 Linux 主机通过用户态解耦目录与后台进程守护运行的长耗时命令执行机制，支持客户端异步轮询进程状态、增量获取日志及精确捕获最终退出码。
_Avoid_: Foreground Process (前台阻塞进程), Daemon Thread (守护线程)

**Exclude Filter (传输排除过滤)**:
在双向流式目录归档传输过程中，依据 Glob 通配符模式或项目级 `.gitignore` 规则动态拦截并剔除冗余依赖与二进制文件的机制。
_Avoid_: Blacklist (非标准黑名单), Silent Skip

**Executable Permission Compensation (可执行权限补偿)**:
在跨平台（如 Windows NTFS 向远程 Linux/Unix）执行流式目录传输时，因宿主机文件系统缺失 POSIX 权限位，依据文件扩展名、Shebang（`#!/`）头或显式规则在归档阶段自动补全 `0o755` 可执行权限并规范普通文件为 `0o644` 的机制。
_Avoid_: Chmod Post-Hook (事后全量改权), Raw Windows Mode (透传 Windows 伪权限)

**Privilege Escalation (非交互特权提权 / Sudo)**:
在无 TTY 分配的无状态执行环境中，通过专有密码流管道（`sudo -S`）将受管凭据无回显下发至安全进程的特权命令提升机制。
_Avoid_: Root Login (直接以 Root 建连), Insecure Command Piping (明文命令管道)

**Dynamic SOCKS5 Proxy (动态 SOCKS5 代理)**:
在本地监听标准 SOCKS5 协议端口，将客户端所有动态 TCP/IP 连接基于 SSH 底层物理连接实施多路复用隧道转发至远程网络边界的动态穿透机制。
_Avoid_: Fixed Forwarding (固定单端口转发), HTTP Tunnel (纯 HTTP 隧道)

**CLI Diagnostic Probe (CLI 诊断探针)**:
在命令行执行阶段用于快速自省 Node.js 运行时、操作系统兼容性、本地 OpenSSH 密钥链与 SSH Agent 存活性的一组无状态轻量探针。
_Avoid_: Telemetry (遥测), Benchmark (性能基准测试)

**Self-Inspection Doctor (自检诊断器)**:
由 `--doctor` 标志触发的四维全景自检套件，串联运行环境、本地密钥、环境变量合规性与远程目标连通性测试，并输出结构化 PASS/WARN/FAIL 诊断报告与修复指引。
_Avoid_: Health Check Endpoint (仅指 HTTP /health 探针), Debug Mode (调试模式)

### 安全合规与审计跟踪 (Safety, Audit & Compliance)

**Audit Trail (审计轨迹)**:
按时间序列严格递增、完整记录 AI Agent 或宿主客户端发起之所有远程运维操作全生命周期的结构化不可变证据链。
_Avoid_: System Log (系统常规日志), Debug Trace (调试追踪), Console Print

**Audit Sink (审计汇聚端)**:
负责对审计事件实施结构化序列化、文件尺寸滚动切割或标准流重定向的可插拔持久化中枢。
_Avoid_: Logger Adapter, Output Stream (裸输出流), Collector Service

**Audit Event (审计事件)**:
包含事件唯一全局 ID、精确 ISO 时间戳、目标连接元数据、操作分类、安全脱敏入参、执行耗时及合规结果的原子不可变数据载荷。
_Avoid_: Log Entry (普通日志条目), Log Line, Message Packet

**Credential Sanitizer (凭据脱敏引擎)**:
在审计事件持久化前深度遍历参数树与异常信息并利用模式匹配强力遮蔽密码、私钥、Token、内联命令凭据及高敏文件正文的防护管道。
_Avoid_: Filter (模糊过滤器), Masker, Stripper

**Host Key Policy (主机指纹校验策略)**:
在 SSH 握手阶段依据本地 `known_hosts` 校验远程服务器公钥指纹的安全判定策略（支持 `strict`、`tofu`、`warn`、`off` 四档，默认对已知主机指纹突变强制阻断以防范中间人攻击）。
_Avoid_: Trust All, Cert Verification, Fingerprint Bypass

**Security Mode (安全运行模式)**:
由服务端全局控制的工具开放范围与远程执行权限档位，严格收敛为只读巡检模式（`readonly`）与标准防护模式（`standard`）两档。
_Avoid_: Permission Level, Access Profile, Safe Mode, Permissive Mode (与危险命令逃生门混淆)

**Local Path Sandbox (本地路径沙箱)**:
约束 SFTP 宿主机文件读写工具仅可访问白名单根目录集合并防范软链接逃逸的文件系统隔离边界；在网络暴露模式下未显式配置时默认熔断关闭本地文件传输。
_Avoid_: Chroot, Working Directory, Local Filter

**Tool Annotations (工具安全注解)**:
附着于 MCP 工具元数据上的声明式行为语义标记（只读、破坏性、幂等性、开放世界），用于辅助 AI 客户端实施差异化人工审批策略。
_Avoid_: Tool Tags, Tool Labels, Metadata Comments

### 服务标识与多实例编排 (Server Identity & Multi-Instance)

**Server Identity (服务身份标识)**:
在同一 AI 客户端挂载多个 MCP SSH 服务实例时，通过命令行标志（`--server-name`）或规范环境变量（`MCP_SSH_SERVER_NAME`）显式赋予单个服务进程的唯一命名空间与辨识名。
_Avoid_: Instance ID, Process Name, Tag

**Server Instructions (服务引导指示)**:
在 MCP 握手协商阶段直接注入至协议根级 `instructions` 字段、用于指导大模型精准领会当前服务角色定位与操作边界的自然语言上下文。
_Avoid_: System Prompt (模型底层系统提示词), Guide Text, README

**Tool Description Decoration (工具描述修饰)**:
当配置自定义服务身份标识时，在所有对外暴露的工具描述前透明追加 `[<serverName>] ` 紧凑前缀的轻量渲染机制，防止多服务并存时大模型混淆工具归属。
_Avoid_: Tool Renaming (重命名工具名), Tool Alias

### 多主机集群调度与防爆韧性 (Multi-Host Scheduling & Resilience)

**Connection Circuit Breaker (连接防爆熔断器)**:
内嵌于连接池（`ConnectionPool`）的三态（`closed` 闭合正常 / `open` 熔断冷却 / `half_open` 半开探活）宿主机资源保护状态机；当目标主机建连失败时触发强制冷却，在冷却期内于内存层微秒级短路拒绝重复建连请求（零底层 Socket / FD 分配），防范离线主机引发重试风暴与连接雪崩。
_Avoid_: Rate Limiter (速率限制器), Firewall (防火墙), Retry Queue (重试队列)

**Cooldown Period (失败冷却期)**:
目标主机建连握手失败后熔断器保持 `open` 阻断状态的静默隔离时间窗口（默认 60 秒）；在此窗口内所有指向该主机的显式或惰性建连均立即抛出 `HostInCooldownError` 快速跳过，冷却期满后自动转入 `half_open` 放行单次探活。
_Avoid_: Backoff Sleep (阻塞式退避休眠), Blacklist (永久黑名单)

**Fast Probe Timeout (快速探测超时)**:
在多主机异步预连接与集群批量调度场景下，为防止单台离线或丢包主机长期挂起握手通道而设定的短周期建连超时阈值（通过 `MCP_SSH_CONNECT_TIMEOUT_MS` 配置，默认 6000ms），超时瞬间立即销毁底层 Socket。
_Avoid_: Command Timeout (命令执行超时), KeepAlive Interval (心跳保活间隔)

**Multi-Target Pre-connection (多主机异步预连接)**:
在 MCP 服务启动阶段，依据 `MCP_SSH_PRECONNECT_TARGETS` 规范环境变量配置的逗号分隔主机别名列表，于后台非阻塞并发建立多条 SSH 物理连接的软容错（Fail-Soft）预热机制；首个成功建连节点自动设为默认连接，单点失败仅记入熔断器而不中断服务启动。
_Avoid_: Blocking Init (阻塞式初始化), Hard Fail Startup (单点失败阻断启动)

**Target Resolver (目标解析器)**:
负责将用户或大模型输入的抽象目标选择器（`Target Selector`，含 `@all_active` 活跃连接宏、`@all_configured` 配置别名宏、`web-*` 通配符模式及显式连接 ID / 别名列表）保序去重解析为唯一可执行目标集合，并协调按需惰性建连（Lazy Connect）的路由解析组件。
_Avoid_: Host Scanner (主机扫描器), DNS Resolver (域名解析器)

**Batch Execution (`BatchExecService` / `ssh_batch_exec` 批量命令执行)**:
面向多目标主机集合实施并发限流（`parallel` 信号量池控制）或渐进串行（`serial` 支持 `stopOnError` 遇错中断跳过 `skipped`）的集群命令调度引擎；强制执行前置安全守卫一票否决与单节点 16KB 紧凑输出截断，输出汇总统计与逐节点结构化结果明细。
_Avoid_: Loop Exec (客户端循环单发), Ansible Playbook (重型外部编排器)

**Transparent Reconnect (操作前透明重连)**:
当静态预建连或配置别名物理连接因网络抖动意外失活后，在下发新远程操作前受熔断器保护自动按原配置重建物理链路的连接层自愈机制（严禁重放已下发中断的远程命令）。
_Avoid_: Auto Retry (混淆命令重放), KeepAlive (混淆心跳保活)

### 开源工程与自动化发版体系 (OSS Engineering & Release Infrastructure)

**Binary CI/CD Workflow (二元 CI/CD 工作流)**:
遵循关注点分离原则，将日常 PR 质量守门与代码集成（`ci.yml`）与打标生产发行（`release.yml`）严格解耦的双轨流水线架构体系。
_Avoid_: Monolithic Workflow (单一全量工作流), Combined Action

**Immutable Release Artifact (不可变发布制品)**:
发版阶段遵循“Build Once, Distribute Everywhere”原则，单次编译生成并附带 SHA-256 校验和防伪清单的不可变归档包（如 npm 压缩包与多架构容器镜像）。
_Avoid_: Dynamic Build, Mutable Package

**Path Fast-Pass (路径短路直通)**:
在持续集成（CI）流水线中通过路径变动分析，当变更仅涉及文档、配置或元数据时自动短路跳过费时耗算力的测试矩阵并秒级盖戳放行的安全加速机制。
_Avoid_: Force Skip, Bypass Rule

**Step Summary Dashboard (看板摘要直出)**:
在 GitHub Actions 任务终结时直接利用 `$GITHUB_STEP_SUMMARY` 输出富文本表格、测试通过率及制品拉取指令清单的结构化开发者体验报告。
_Avoid_: Raw Console Output, Log Scraping

**Git Hook Guard (Git 钩子守门器)**:
基于 `.githooks/commit-msg` 在本地代码提交（`git commit`）阶段对 Conventional Commits 格式实施实时拦截与语法校验的原生守门机制。
_Avoid_: Husky, Commit Linter

**Setup Wizard (环境初始化向导)**:
基于 `scripts/setup.sh` 自动探查 Node.js 运行时、绑定本地 Git Hooks 路径并提示依赖就绪状态的开箱即用初始化工具。
_Avoid_: Init Script, Configurator


