> 该文件是项目的“长期记忆”，每次完成一轮需求后都要更新。

# JOB.md — Daen的ED

## 项目理解

- 应用名：Daen的ED（`fn-daen-edgeone-dnspod`），飞牛 fnOS 原生应用。
- 目标用户：有公网 IPv6、使用腾讯云 EdgeOne 和 DNSPod 的家庭 NAS / 小站用户。
- 解决的问题：家宽 IPv6 前缀会变化，需要定时把最新 IPv6 写入 EdgeOne 源站组和 DNSPod AAAA 记录。
- 两个功能互不影响：EdgeOne 维护源站组；DNSPod 维护域名解析。

## 技术架构

- 类型：Native 应用，Node.js（fnOS 提供 `nodejs_v22` 运行时）。
- 访问方式：统一网关 `/app/fn-daen-edgeone-dnspod` + Unix Socket `${TRIM_APPDEST}/app.sock`，不占 TCP 端口。
- 前端：原生 HTML/CSS/JS，无构建步骤、无 CDN、无第三方依赖；毛玻璃 + 深/浅色 + 响应式。
- 后端：Node 内置模块（http、https、fs、crypto、os、dns），零 npm 依赖。
- 数据：`TRIM_PKGVAR/edgeone.json`、`dnspod.json`（设置 + 列表 + 运行状态），原子写入，权限 0600。
- 日志：`TRIM_PKGVAR/logs/{app,edgeone,dnspod}.log`，1MB 轮转保留 1 份备份。
- 打包：`fnpack build`；`scripts/build.js` 负责组装暂存目录；`platform=all`，包内无架构相关二进制。

## 核心模块

| 路径 | 职责 |
|---|---|
| `manifest` | appname、版本、网关依赖、`nodejs_v22`、`os_min_version=1.2.1102` |
| `cmd/main` | start/stop/status；PATH、Socket、PID、日志；status 返回 0/3 |
| `cmd/install_init` | 创建日志目录（幂等） |
| `cmd/uninstall_init` | 卸载前尽量停进程，保留用户数据 |
| `config/privilege` | `run-as=package` |
| `config/resource` | `{}`，不申请额外资源 |
| `app/ui/config` | 入口 ID `fn-daen-edgeone-dnspod.main`，gatewaySocket `app.sock` |
| `app/server/server.js` | HTTP 服务、静态文件、前缀处理、优雅退出、自动恢复任务 |
| `app/server/config.js` | 常量、默认值、周期换算、在线服务列表 |
| `app/server/store.js` | JSON 读写、默认值合并、损坏文件备份 |
| `app/server/logger.js` | 文件日志、轮转、读取尾部、清空 |
| `app/server/ipv6.js` | 在线/网卡获取、IPv6 校验压缩、链路本地过滤、按系统出口地址选择网卡地址 |
| `app/server/edgeone.js` | TC3-HMAC-SHA256 签名、DescribeZones/DescribeOriginGroup/ModifyOriginGroup、每轮同步 |
| `app/server/dnspod.js` | Domain.List/Record.List/Record.Modify/Record.Create、最长后缀匹配、每轮同步 |
| `app/server/scheduler.js` | 每功能定时器、防重入、手动同步、状态回写、重启恢复 |
| `app/server/validate.js` | 设置/列表/启动前校验、编辑后重置行状态 |
| `app/server/api.js` | REST 路由、统一响应、409 运行中禁编辑 |
| `app/server/public/*` | 两个选项卡、设置/列表/日志/确认弹窗、3 秒状态轮询 |
| `scripts/build.js` | 读 manifest、找 fnpack、语法检查、组装 stage、打包 |
| `scripts/clean.js` | fpk 备份到 `.trash/` 后清理 build |

## 数据模型要点

- `settings`：EdgeOne `secretId/secretKey`；DNSPod `apiId/apiToken`；公共 `intervalValue/intervalUnit/ipv6Source/onlineService/nicName`。
- `targets`：EdgeOne 为 `zoneId + groupNames[]`；DNSPod 为 `domain`；都含行级 `lastIpv6/lastStatus/lastSyncAt/lastError`。
- `runtime`：`running/lastRunAt/lastResult/lastMessage/lastIpv6/lastIpv6Source/nextRunAt`。
- 行级 `lastIpv6` 只在该行成功后更新；用于“当前 IPv6”列和跳过判断。

## 最新变更（1.0.0）

- 从零实现整个应用：骨架、后端、前端、构建脚本、文档。
- 已确认的行为：
  - EdgeOne 覆盖源站组，只保留新 IPv6；
  - 组内无 IP_DOMAIN 源站时跳过（安全保护）；
  - DNSPod 更新该主机名下所有启用 AAAA；不存在则创建；暂停跳过；
  - 默认周期 30 分钟；
  - 密钥明文存储、明文展示；
  - 所有登录用户可操作。
- 文档变更（未发版）：`AGENTS.md` 已重写为可复用的 fnOS 原生应用通用模板，补充了平台事实、推荐架构、构建规范、测试边界、已知坑和开工 SOP；应用代码与版本号未变。
- 构建工具变更（未发版）：本机 fnpack 已升级到 1.3.4。1.3.4 的 `build` 默认要求开发者证书，`scripts/build.js` 改为默认追加 `--nosign` 生成本地未签名包；需要签名时用 `--sign`（需先 `fnpack cert import -key ... -crt ...` 导入证书）。同时增加 fnpack 版本检查（≥1.3.4）。
- 界面/文档变更（未发版）：所有输入框占位提示改为虚构示例（API ID `123456`、ZoneId `zone-xxxxxxxxxxxx`、域名 `www.example.com` 等），不再使用真实测试数据；README 重写为图文版，引用 `doc/image/0.png` ~ `5.png` 六张截图（0 为应用中心，1~5 为应用界面）。
- **网卡/在线 IPv6 源地址修复（2026-12-24）**：同一网卡存在多个全局地址（旧前缀/新前缀、临时地址）时，按 `/proc` 排序取第一个会选错（实测应选 450:b740，旧逻辑选到 455:5b00）；且 455 前缀 TCP 出站超时，导致在线获取全部失败。现在：
  - 逐个本机 IPv6 绑定源地址做短 TCP 可达性探测，筛掉“有地址但出不去”的前缀；
  - 在线获取绑定可用源地址（等价于 `curl --interface`）再请求，多个源/服务依次尝试；
  - 网卡模式在可达地址里优先内核实际出口地址（UDP connect 选择），否则第一个可达；探测不到才回退原排序。
  UI 提示与测试结果同步说明（显示“已按可用性与系统实际出口选择”）。

## 最新变更（1.0.1）

- 版本号 1.0.1。
- 在线 IPv6 服务新增 `ip.sb`（`https://api-ipv6.ip.sb/ip`），共 5 个服务；默认仍为 icanhazip，兜底顺序中 ip.sb 在最后。
- 合入源地址修复：在线/网卡获取先逐地址做 TCP 可达性探测，在线请求绑定可用源地址重试；探测目标也包含 ip.sb。
- 更新 README、updateLog/1.0.1_zh_cn.md、updateLog/1.0.1_en.md、需求实现说明书。

## 当前进度

- 已完成：全部功能代码、前端界面、构建/清理脚本、README（中英）、更新日志、JOB。
- 已完成验证：
  - 本地 HTTP 服务、静态页面、前后端路由；
  - 新增 `ip.sb`（`https://api-ipv6.ip.sb/ip`）在线服务，本地绑定源地址验证返回当前出口 IPv6；
  - 在线/网卡 IPv6 获取（真实网络）；源地址修复后本地验证：多个候选可达性探测生效，在线获取绑定可用源地址（Windows 实测 `3cdf` 与在线回显一致），NIC 模式选择 `probe-outbound`；
  - EdgeOne `DescribeZones`、`DescribeOriginGroup`（真实账号，只读）；
  - DNSPod `Domain.List`、域名拆分（真实账号，只读）；
  - 目标增删改校验、重复检测、空列表启动校验；
  - 前端桌面/手机布局、设置/添加/日志弹窗（浏览器实测）；
  - fnpack 打包成功，包内结构正确；clean 脚本备份到 `.trash/` 后重建成功；
  - 用户已在 fnOS 上安装并实测 EdgeOne / DNSPod 真实写入通过。
- 最终产物：`build/fn-daen-edgeone-dnspod.fpk`（约 67 KB，版本 1.0.1）。
- 未完成/未验证：
  - 修复后的 fnOS 真机复测：在线获取不再全失败、网卡模式选中 `450:b740`（本地 Windows 已验证探测/绑定逻辑）；
  - ARM64 真机（包内无架构二进制，理论上通用）。

## 待办事项

1. 用户重新安装修复包：在线模式点“测试获取”应成功；网卡模式应选中 `2409:8a3c:450:b740:...`。
2. 如仍不一致，采集 NAS 的 `cat /proc/net/if_inet6`、`ip -6 route get 2400:3200::1` 与 `curl -6 --interface <地址> https://ipv6.icanhazip.com` 继续排查。
3. 如需支持 IPv4、更多 DNS 服务商或通知渠道，再迭代。
4. 如需应用签名发布，补充证书并调整 fnpack 参数。

## 关键决策

- 选 Node + 零依赖：包体 0.06MB，离线可装；自己实现 TC3 签名而非引入腾讯云 SDK。
- 选统一网关 + Unix Socket：复用 NAS 域名和登录态，不占端口，符合 fnOS 推荐。
- 选原生前端无构建：避免“忘记构建前端”，新手易读。
- 选 JSON 而非 SQLite：数据量极小，方便用户备份。
- 只在 IP 变化或行未成功时写接口：降低 API 调用和误操作。
- EdgeOne 同名组报错而非猜测：避免改错组。
- 页面上“当前 IPv6”按行显示最后成功值：失败行不会假装已更新。
- 网卡多地址先做可达性探测再选：`/proc` 顺序/稳定地址优先会选到旧前缀，且旧前缀可能 TCP 出站超时；以短 TCP 探测筛出可达地址，优先内核出口（UDP connect），在线获取也绑定可用源地址重试。
- 构建默认 `--nosign`：本地调试不需要证书；正式签名时再显式 `--sign`，避免每次构建被“证书未配置”卡住。
- 每个新项目都下载最新版 fnpack（当前 1.3.4）：旧版没有 `cert` / `--nosign`，会直接构建失败。

## 踩过的坑

1. **manifest 不要写注释**：fnpack 对 `#` 注释支持不可靠，manifest 保持纯键值，说明写进 JOB.md。
2. **cmd 脚本必须 LF**：Windows 下 CRLF 会导致 fnOS 上 `bad interpreter`。已加 `.gitattributes`（`cmd/* eol=lf`），构建时也会强制转换。
3. **Git Bash 路径转换**：本地测试时 `GATEWAY_PREFIX=/app/...` 会被 MSYS 转成 `C:/Program Files/Git/app/...`，导致前缀匹配失败。测试时不要手动传该环境变量，使用代码默认值。
4. **fnpack 在 Windows 上生成的 cmd 权限是 0666**：与既有项目一致，fnOS 仍能执行；不必强行 chmod。
5. **fnpack 1.3.4 默认要求签名**：直接 `fnpack build` 报 `Developer certificate is not configured`；本地调试必须加 `--nosign`，正式发布先 `fnpack cert import -key ... -crt ...` 再 `--sign`。
6. **TEO 接口字段名**：更新用 `ModifyOriginGroup` 的 `Records`（不是 `Origins`），记录字段是 `Record`；`DescribeOriginGroup` 过滤键是 `origin-group-name`。
7. **DNSPod 空记录不是错误**：`Record.List` 返回 `status.code=10` 表示列表为空，需要走创建流程。
8. **DNSPod 需要 User-Agent**：不带 UA 可能被拒绝。
9. **IPv6 地址筛选**：必须排除 `fe80::/10`、`::ffff:`、组播、回环；/proc 的 flags 0x01/0x20/0x40/0x80 分别对应临时/弃用/tentative/permanent。
10. **轮询只拉 status 不够**：后台任务执行后行级状态不会更新，已改为 `lastRunAt` 变化时再拉一次 config。
11. **Node 的 IPv6 请求**：`https.request` 需要 `family: 6` + 自定义 `lookup`，并关闭 `autoSelectFamily`，否则可能解析到 A 记录。
12. **停止应用不能把 running 改 false**：否则重启后不会自动恢复任务；SIGTERM 只清定时器。
13. **网卡有多个全局 IPv6 时取“第一个”会错**：fnOS 上可能同时有新旧前缀（如 `450:b740` 与 `455:5b00`），`/proc` 顺序/稳定排序不可靠；且旧前缀可能出站黑洞，导致在线获取全超时。现在逐个源地址做短 TCP 探测筛可达，在线请求用 `localAddress` 绑定（等价 `curl --interface`），网卡模式在可达里优先 UDP connect 得到的出口地址。本地验证：旧排序首选 `f097`，内核出口/在线回显 `3cdf`，修复后选 `3cdf`。
