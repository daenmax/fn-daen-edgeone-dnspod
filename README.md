# Daen的ED

> 飞牛 fnOS 原生应用：定时把本机最新的 IPv6 地址写入 **EdgeOne 源站组** 和 **DNSPod AAAA 记录**。
>
> 应用 ID：`fn-daen-edgeone-dnspod` · 当前版本：`1.0.1`

![应用中心](doc/image/0.png)

<p align="center"><sub>在飞牛应用中心安装后即可打开；应用依赖 Node.js v22。</sub></p>

## 目录

- [功能特性](#功能特性)
- [界面预览](#界面预览)
- [环境要求](#环境要求)
- [安装](#安装)
- [使用](#使用)
- [同步规则（重要）](#同步规则重要)
- [设置项说明](#设置项说明)
- [常见问题](#常见问题)
- [构建与清理](#构建与清理)
- [安全与隐私](#安全与隐私)
- [项目结构](#项目结构)
- [English](#english)

---

## 功能特性

- **EdgeOne**：按站点（ZoneId）+ 源站组名称，把源站组覆盖更新为本机最新 IPv6。
- **DNSPod**：按完整域名（如 `www.example.com`）更新 AAAA 记录；记录不存在时自动创建。
- **两个任务完全独立**：各自的凭据、同步周期、IPv6 获取方式、启停状态、日志和“最后一次状态”。
- **IPv6 双来源**：
  - 在线获取：icanhazip、seeip、wtfismyip、ident.me、ip.sb，失败自动切换；自动绑定本机可用 IPv6 源地址，避免内核默认选到坏前缀；
  - 网卡获取：自动排除 `fe80::` 链路本地；逐个候选做可达性探测，多个地址时优先系统实际出口地址。
- **只在需要时写接口**：IPv6 未变化且上次成功时跳过，避免频繁调用云端 API。
- **重启自动恢复**：应用/设备重启后，按上次的启停状态恢复任务。
- **状态与日志**：每行独立状态、最后一次执行结果、可查看/清空的日志（1MB 轮转）。
- **界面**：深/浅色跟随系统、毛玻璃质感、桌面与手机响应式。

## 界面预览

> 以下截图为 1.0.0 的实际界面；1.0.1 新增在线服务 `ip.sb` 并改进源地址选择，界面布局一致。截图中的站点 ID、域名、源站组名称等仅为演示数据。

### EdgeOne 主界面

![EdgeOne 主界面](doc/image/1.png)

<p align="center"><sub>运行状态、本机 IPv6、源站组列表。</sub></p>

### EdgeOne 设置

![EdgeOne 设置](doc/image/2.png)

<p align="center"><sub>凭据、同步周期、IPv6 获取方式；支持“测试连接”和“测试获取”。</sub></p>

### 添加源站组

![添加源站组](doc/image/3.png)

<p align="center"><sub>一个 ZoneId 可以对应多个源站组名称，用英文逗号分隔。</sub></p>

### DNSPod 主界面

![DNSPod 主界面](doc/image/4.png)

<p align="center"><sub>域名列表、每行当前 IPv6 与同步状态；任务运行中列表锁定。</sub></p>

### DNSPod 设置

![DNSPod 设置](doc/image/5.png)

<p align="center"><sub>API ID / API Token、同步周期、在线 IPv6 服务。</sub></p>

## 环境要求

- 飞牛 fnOS ≥ **1.2.1102**（需要统一网关和 `nodejs_v22` 运行时）。
- NAS 需要有可用的**公网 IPv6**。
- 腾讯云账号需要 EdgeOne（TEO）读/写权限；DNSPod 需要 API Token。
- 打包需要 **fnpack 1.3.4+**。

## 安装

1. 在开发机运行 `build.bat`（或 `node scripts/build.js`）。
2. 在飞牛应用中心安装 `build/fn-daen-edgeone-dnspod.fpk`。
3. 打开「Daen的ED」。

> 默认生成**未签名**的本地调试包，安装时系统可能提示第三方应用风险，属于预期行为。
> 正式签名：先 `fnpack cert import -key developer.key -crt developer.crt`，再运行 `build.bat --sign`。

## 使用

### EdgeOne

1. 点「设置」，填写：
   - SecretId / SecretKey（[腾讯云 API 密钥](https://console.cloud.tencent.com/cam/capi)）
   - 同步周期（默认 30 分钟，范围 1 分钟 ~ 24 小时）
   - IPv6 获取方式：在线获取或网卡
2. 点「测试连接」确认密钥有效；点「测试获取」确认能拿到 IPv6。
3. 点「添加」，填写站点 ID（如 `zone-xxxxxxxxxxxx`）和源站组名称（多个用逗号分隔，如 `group1,group2`）。
4. 点「启动」。

### DNSPod

1. 点「设置」，填写 API ID / API Token（[DNSPod API Token](https://console.dnspod.cn/account/token/token)）、周期和 IPv6 获取方式。
2. 点「添加」，填写完整主机名，例如 `www.example.com`；根域名 `example.com` 也可以。
3. 点「启动」。

### 状态与日志

- **本机 IPv6**：最近一次成功获取的地址；悬停可看来源。
- **状态徽章**：最后一次执行结果和时间；悬停可看摘要。
- **列表“当前 IPv6”**：该行最近一次**成功写入**的值，失败的行不会显示成已更新。
- **日志**：查看最近 500 行，可刷新、清空；单文件超过 1MB 自动轮转。
- 任务运行中列表锁定；关闭任务后才能添加/修改/删除。

## 同步规则（重要）

### 定时与触发

- 点「启动」后**立即执行一轮**，之后按周期执行。
- 周期从本轮开始时间计算；本轮耗时超过周期时，下一轮会尽快开始。
- 只对“IPv6 变化”或“上次未成功”的行调用云端写接口；其余行跳过并记日志。
- 同一功能同一时刻只跑一轮；手动“立即同步”遇到执行中会提示稍候。
- 应用/设备重启后，按持久化开关自动恢复任务。

### IPv6 获取

- **在线获取**：自动探测本机哪些 IPv6 源地址真的能出网，像 `curl --interface` 一样绑定可用源地址再请求；某个服务失败会依次尝试其余服务。
- **网卡获取**：从系统网卡读取全局 IPv6，排除 `fe80::/10`、`::1`、IPv4-mapped、组播；逐个候选做短 TCP 可达性探测，筛掉“有地址但出不去”的旧前缀；多个可达时优先系统实际出口地址。
- 取不到合法 IPv6 时，本轮失败，不修改任何线上记录。

### EdgeOne

- 按**源站组名称精确匹配**；同名组超过 1 个时直接报错，避免改错。
- **覆盖机制**：更新时删除组内原有源站，只保留新 IPv6 这一条记录。
- 组内没有任何 `IP_DOMAIN` 源站（例如纯 COS/S3 组）时跳过并报错，避免误删对象存储配置。
- 一个 ZoneId 下多个源站组逐个处理；某个失败不影响其他组，最终状态区分成功/部分失败/失败。

### DNSPod

- 用 `Domain.List` 做**最长后缀匹配**，把 `a.b.example.com` 拆成主域名 `example.com` + 主机记录 `a.b`。
- 更新该主机名下**所有启用的 AAAA 记录**（多线路全部更新），保留原 TTL 和线路。
- 暂停/禁用的记录跳过；如果全部记录都是暂停状态，该行失败并提示。
- 记录不存在时自动创建：默认线路、TTL 600。
- 域名不在当前账号下时，该行失败并提示。

## 设置项说明

| 功能 | 字段 | 说明 |
|---|---|---|
| 公共 | 同步周期 | 数字 + 分钟/小时，范围 1 分钟 ~ 24 小时，默认 30 分钟 |
| 公共 | IPv6 获取方式 | 在线获取 / 网卡 |
| 公共 | 在线服务 | icanhazip / seeip / wtfismyip / ident.me / ip.sb |
| 公共 | 网卡 | 选择后只读取该网卡的全局 IPv6 |
| EdgeOne | SecretId / SecretKey | 腾讯云 API 密钥，需要 TEO 权限 |
| DNSPod | API ID / API Token | DNSPod 经典 API 凭据 |
| 列表 | 站点 ID / 源站组 | EdgeOne：ZoneId + 一个或多个组名（逗号分隔） |
| 列表 | 域名 | DNSPod：完整主机名，记录类型固定 AAAA |

## 常见问题

| 现象 | 处理 |
|---|---|
| 启动提示“请先添加至少一行源站组 / 一个域名” | 先添加数据再启动 |
| 启动提示“网卡没有可用的全局 IPv6” | 在设置里点“测试获取”，确认网卡和地址 |
| 网卡有多个 IPv6，选到的不是网络面板显示的地址 | 新版本会逐个探测可达性，并按系统实际出口地址选择；升级后重新点“测试获取”确认 |
| 在线获取全部失败 | 应用会自动绑定各网卡可用源地址重试；若仍失败，检查 NAS 的 IPv6 出网能力或换一个服务 |
| EdgeOne 提示“存在多个同名源站组” | 到 EdgeOne 控制台把组名改成唯一 |
| EdgeOne 提示“源站组内没有 IP_DOMAIN 源站” | 该组可能是 COS/S3 组，请换一个 IPv6 回源组 |
| DNSPod 提示“域名不在当前账号下” | 检查 API Token 是否属于该域名所在账号 |
| DNSPod 提示“AAAA 记录均为暂停状态” | 到 DNSPod 控制台启用记录 |
| 安装时提示未签名 | 本地调试包默认未签名；正式发布请导入证书后 `build.bat --sign` |
| 应用中心启动失败 | 查看 `TRIM_PKGVAR/logs/app.log` |
| 修改设置后没有立刻同步 | 下一轮按新周期执行；可点“立即同步”验证 |

## 构建与清理

> 需要 **fnpack 1.3.4+**：<https://developer.fnnas.com/docs/cli/fnpack/>
> Windows 下载 `fnpack-<版本>-windows-amd64`，把文件名改为 `fnpack.exe`。
> **每次开新项目都重新下载最新版**，旧版没有 `cert` / `--nosign`，会直接构建失败。

```bat
build.bat          :: 组装暂存目录 -> fnpack build --nosign -> build\fn-daen-edgeone-dnspod.fpk
build.bat --sign   :: 使用已导入的开发者证书签名
clean.bat          :: 已有 fpk 备份到 .trash\ 后删除 build\
```

- `build.bat` / `clean.bat` 只是薄封装，核心逻辑在 `scripts/build.js`、`scripts/clean.js`，Linux/macOS 也可直接运行。
- 构建脚本会检查 fnpack 版本（≥1.3.4），从 `manifest` 读取 `appname` / `version`，并对 `app/server/*.js` 做语法检查。
- fnpack 查找顺序：`PATH` → 环境变量 `FNPACK` → 项目上一级目录 → `tools/`。
- 版本号只在 `manifest` 维护。

## 安全与隐私

- 密钥保存在 `TRIM_PKGVAR/edgeone.json`、`dnspod.json`，文件权限 `0600`。
- 按需求，页面会**明文展示**密钥；所有能登录 NAS 并打开应用的用户都可以查看和操作。
- 应用只访问腾讯云 API 和你选择的 IPv6 回显服务，不上传其他数据。
- 卸载应用时保留 `TRIM_PKGVAR` 中的配置和日志，重装后可继续使用。

## 项目结构

```text
manifest                    应用清单
cmd/main                    start / stop / status
config/                     privilege、resource
app/ui/                     桌面入口与图标
app/server/                 Node 后端（零第三方依赖）
app/server/public/          前端页面
scripts/build.js            构建逻辑（跨平台）
scripts/clean.js            清理逻辑（跨平台）
doc/image/                  README 截图
updateLog/                  版本更新日志（中英）
```

## 更新日志

- [1.0.1 中文](updateLog/1.0.1_zh_cn.md)
- [1.0.1 English](updateLog/1.0.1_en.md)
- [1.0.0 中文](updateLog/1.0.0_zh_cn.md)
- [1.0.0 English](updateLog/1.0.0_en.md)

---

## English

A native fnOS app that periodically writes the NAS's latest IPv6 address to **EdgeOne origin groups** and **DNSPod AAAA records**.

### Highlights

- Two independent tasks with their own credentials, interval, IPv6 source, start/stop state, logs and last-run status.
- IPv6 from four online echo services (automatic fallback) or a selected network interface.
- Writes only when the address changed or the previous run failed.
- Tasks resume automatically after an app or device restart.
- Per-row status, log viewer/clear, 1 MB rotation, light/dark theme and responsive layout.

### Screenshots

See the [界面预览](#界面预览) section above for the full gallery.

### Requirements

- fnOS ≥ **1.2.1102** (unified gateway + `nodejs_v22` runtime).
- A working public IPv6 address on the NAS.
- Tencent Cloud credentials with EdgeOne (TEO) permissions, and a DNSPod API token.
- **fnpack 1.3.4+** for building.

### Install

1. Run `build.bat` (or `node scripts/build.js`).
2. Install `build/fn-daen-edgeone-dnspod.fpk` from App Center.
3. Open **Daen的ED**.

Local builds are **unsigned** by default. For a signed package, import a developer certificate with `fnpack cert import -key developer.key -crt developer.crt`, then run `build.bat --sign`.

### Usage

- **EdgeOne**: set SecretId/SecretKey, interval and IPv6 source; add a ZoneId and one or more origin group names (comma-separated); press Start.
- **DNSPod**: set API ID/API Token; add full hostnames; press Start.
- The list is locked while a task is running.
- The “Current IPv6” column shows the last value successfully written for that row.
- Logs keep the latest 500 lines in the UI and rotate at 1 MB.

### Sync rules

- Start runs one round immediately, then follows the interval.
- **EdgeOne** replaces the whole origin group: existing origins are removed and only the new IPv6 record remains. Groups with no `IP_DOMAIN` origin are skipped to avoid deleting COS/S3 configuration. Duplicate group names cause an error.
- **DNSPod** updates all enabled AAAA records under the hostname (all lines), keeping the original TTL and line. Paused records are skipped. A missing record is created on the default line with TTL 600.
- No valid IPv6 means no cloud write at all.

### Build / clean

```bat
build.bat          :: stage files -> fnpack build --nosign -> build\fn-daen-edgeone-dnspod.fpk
build.bat --sign   :: sign with the imported developer certificate
clean.bat          :: back up existing fpk to .trash\ then remove build\
```

Requires fnpack 1.3.4+: <https://developer.fnnas.com/docs/cli/fnpack/>.
On Windows, download `fnpack-<version>-windows-amd64` and rename it to `fnpack.exe`.

### Security

- Credentials are stored in `TRIM_PKGVAR/*.json` with mode 0600 and displayed in plain text in the UI, as requested.
- Every NAS user who can open the app can view and operate it.
- The app only calls Tencent Cloud APIs and the selected IPv6 echo service. No telemetry.

### Troubleshooting

| Symptom | Fix |
|---|---|
| “Add at least one origin group / domain” | Add a row before starting |
| “No global IPv6 on this NIC” | Use Test IPv6 and check the interface |
| All online services failed | Check IPv6 connectivity / try another service |
| “Multiple origin groups share this name” | Rename the group in the EdgeOne console |
| “Origin group has no IP_DOMAIN origin” | Pick an IPv6 origin group instead of a COS/S3 group |
| “Domain is not in this DNSPod account” | Check the API token belongs to the right account |
| “All AAAA records are paused” | Enable the records in DNSPod |
| Unsigned package warning | Local builds are unsigned; import a certificate and use `build.bat --sign` |
| App fails to start | Check `TRIM_PKGVAR/logs/app.log` |
| Changes do not apply immediately | Wait for the next interval or press “Sync now” |
