# ops-hub 客户端操作踩坑记录

> **适用范围：仅限本仓库 ops-hub。**
> 以下每条都是「用 ops-hub 的 MCP / HTTP / agent 去操作客户端」时踩的坑。
> 不适用于 server-ops 的 SSH 直连运维，也不适用于其它项目，别搬迁结论。

**一句话原则：先读 ops-hub 的状态再动手；解析放本地，别靠客户端原生命令的输出直接下结论；做完检查残留。**

---

## 写文档（本项目的硬要求）

- **每用 mcphub/ops-hub 处理完一件事就沉淀一条** → 不写下次同一问题重查一遍；只写这次真遇到的，不预判、不扩写。
- **一看就知道怎么回事**：症状 → 原因 → 修法 → 验证，四段之内写完 → 写成论文没人看，等于没写。
- **能一行说清就写进本文件，超过一段才开 `docs/<主题>.md`** → 不要为一个小问题开长文。
- **要写清「哪个客户端、哪个服务、哪个接口」** → 只写「远程机器慢」等于没写，下次还得从头查。

---

## 0. 动手前（ops-hub 侧固定动作）

1. `ops_list_clients` 确认目标 `status=online`。离线就停，不要重试。
2. 目标机器当前 job 数不能到 `limits.maxConcurrentJobsPerClient`（默认 4），否则 `startJob` 直接抛「并发任务已达上限」。
3. 用 `clientId` 定位，不要用中文显示名。

---

## 1. `ops_exec` / `/api/clients/:id/exec`

| 坑 | 现象 | 规避 |
|---|---|---|
| `ops_exec` 默认只等 15s | 返回时 job 还是 `running`，只拿到前半段输出 | 用返回的 `job_id` 轮询 `/api/jobs/:id/output`，直到状态进入 `exited/failed/cancelled/interrupted/lost/disconnected` |
| 分页重复 | 输出重复或跳字 | 每轮把上一轮的 `nextOffset` 当 `offset` |
| 输出混流 | 文本夹 `[stderr] ` / `[stdout] ` | 这是 job-manager 加的分界标记，不是命令输出 |
| 命令超长 | `command 太长` | 超过 20000 字符会被拒，改写成文件再执行 |
| 高危命令 | `DANGEROUS_COMMAND` | 命中 `security.dangerousPatterns` 时必须显式 `approveDangerous:true` |
| 任务其实是 agent 侧超时 | `job.error === 'timeout'` | 这是 agent 杀的进程树，不是 hub 断线 |
| **进程身份是 LocalSystem** | 起 Java/Python 服务后报配置全空、回退 jar 默认值（如 `127.0.0.1:3306`） | 经 agent 起的进程不是 Administrator，读不到 `C:\Users\Administrator\...`；要先确认目标服务该读哪份配置，必要时复制到 `C:\Windows\system32\config\systemprofile\` |
| **PS 脚本里写含 `&&`、中文、大括号** | `表达式或语句中包含意外的标记` / `字符串缺少终止符` | PS 4.0 解析器对中文标点和 `&&` 敏感；改用 `;`、把脚本 `WriteAllText` 成 UTF-8 无 BOM 再 `-File` 执行，或用 `.cmd` 包一层 |
| **`ops_list_clients` 搜中文显示名搜不到** | `query:"徐州财经"` 返回 0 条 | `listAgents` 只匹配 `id/name/hostname/os/arch/tags`，**不含 `displayName`**；用 clientId、主机名或 `group` 定位 |

轮询模板：

```python
job = post(f'/clients/{cid}/exec',
           {'command': cmd, 'timeoutMs': 120000, 'approveDangerous': True})['job']
offset = 0
while True:
    o = get(f"/jobs/{job['id']}/output?offset={offset}")
    offset = o['nextOffset']
    if o['job']['status'] in ('exited','failed','cancelled','interrupted','lost','disconnected'):
        break
```

---

## 2. 中文 Windows 输出乱码（ops-hub agent 的编码嗅探导致）

**现象**：`��ɾ p2p.exe`、`? �˿���ռ��`

**ops-hub 侧原因**：agent 的 `newDecodedReader` 只嗅探前 4KB。命令开头是 ASCII
（如 `=== SERVER02 ===`）时会判成 UTF-8，后面的 GBK 字节原样上传；
hub 的 `JobManager._onChunk` 再按 UTF-8 解码，就成乱码。

**规避（按优先级）**：

1. **不要用中文输出判断成败**。用 `exitCode`，或自己 `echo DELETED` / `echo MISSING` 这类 ASCII 标记。
2. PowerShell 命令开头统一加：
   ```
   [Console]::OutputEncoding=[System.Text.Encoding]::UTF8;
   ```
3. 要读中文内容时，先 `Out-File -Encoding utf8` 写到文件，再用 `ops_read_file`（agent 会正确转码）。
4. 已知编码就显式传 `encoding`；`ops_read_file` 支持 `utf-8` / `gbk` / `gb18030` / `utf-16le`。
5. 用 `ConvertTo-Json -Compress` 出结构化结果，彻底绕开文本解析。

---

## 3. 端口判断（ops-hub 上误判过的一类）

### 坑 A：远端 `findstr` 把执行脚本自己算成占用者

```
powershell -Command "netstat -ano | findstr :19002"
```

输出里会出现 `powershell.exe` 自己（PID 就是当前执行进程），看起来「端口仍被占用」。
我在 ops-hub 上实际因此误报过一次 19002。

**规避**：`exec` 只负责取全量 `netstat -ano` 和 `tasklist /fo csv /nh`，
关联和过滤放在 hub 侧或本地脚本：

- 只认 `LISTENING`（UDP 看 `UDP`）且 `PID > 0`；
- 进程名是 `powershell / pwsh / cmd / bash / sh` 的一律排除；
- 不要在一条命令里把取数和 grep 混着做。

### 坑 B：`TIME_WAIT` / `pid=0` 不是占用

`netstat` 里常有几十行 `127.0.0.1:19002 TIME_WAIT 0`（系统内核条目）。
只保留 `LISTENING` / `ESTABLISHED`。

### 坑 C：`tasklist /fi "PID eq 112988"` 报错

```
错误: 无效参数/选项 - 'eq'
```

部分客户端环境解析不了 `/fi` 的 `eq`。改用：

- `tasklist /fo csv /nh` 取全量，本地按 PID 过滤；或
- `Get-CimInstance Win32_Process -Filter "ProcessId=112988"`（最稳）。

### 坑 D：把 `UDP` 行当 `TCP` 解析

`netstat` 的 `TCP` 有 5 列（多一个状态），`UDP` 只有 4 列。按协议分开取，否则 PID 取错列。

---

## 4. 进程与残留（ops-hub job 相关）

| 坑 | 现象 | 规避 |
|---|---|---|
| `cancel` 后进程还活着 | 实测 cancel 后 19001 仍被 `p2p.exe` 占着 | cancel 之后必须复查端口，必要时 `taskkill /PID <pid> /T /F` |
| 并发起两个监听 | `bind: Only one usage of each socket address` | 起监听前先查端口，先杀旧进程 |
| 上传的测试程序忘删 | `C:\Windows\Temp\p2p.exe` 一直留着 | 收尾固定两步：删文件 + 确认端口 |
| 按名字杀进程 | `taskkill /IM xxx.exe` 名字撞车会误杀业务进程 | 按 PID 杀；按名字杀前先 `tasklist` 确认只有目标 |

**ops-hub 侧收尾必查**：自己上传的文件、自己用过的测试端口、是否还有 `running` / `queued` job。

---

## 5. 文件传输（ops-hub 接口细节）

| 项 | 说明 |
|---|---|
| `path` 编码 | `/files/upload?path=` 的 path 必须 URL 编码（反斜杠、中文都要 encode） |
| Content-Type | 上传走原始流（hub 对 `/files/upload` 跳过了 JSON parser），必须 `application/octet-stream` |
| 大文件 | `upload/init` → `upload/chunk` → `upload/complete`；单次 `upload` 适合小文件 |
| 覆盖 | 已存在文件需 `overwrite=1`，默认不覆盖会报错 |
| 下载落点 | 限制在 `data/downloads/<clientId>/` 内 |
| 远端路径 | 必须在 agent 的 `allowedRoots` 内，否则报「路径不在 allowedRoots 内」 |
| 接口不存在 | `/files/upload/init` 之类 404 说明连的 hub 版本没这个路由，先 `curl /health` 和 `ops_access_info` 对版本 |

---

## 6. 客户端身份（ops-hub 规则）

- `clientId` = `sanitizeID(hostname) + "-" + sha256(machineID|hostname)[:10]`；重装可复现，但**改主机名会变**。
- `store.findAgent` 只做**精确**匹配（id / name / hostname，大小写不敏感），**不支持模糊**。先 `ops_list_clients` 拿准确 id。
- 重命名只改 `displayName`，`clientId` 不变；`group` 仍是安装包 `config.json` 里的 `name`。
- 同一 `clientId` 从另一台机器接入会被拒（防顶号）。整机克隆后必须删掉 `agent-state.json` 重新注册。

---

## 7. 限制值（改行为前先看）

**客户端（agent）默认不设任何限制**：只负责执行。

| agent 配置 | 默认 | 含义 |
|---|---|---|
| `maxConcurrentJobs` | `-1` | 并发任务不限 |
| `maxSpoolMB` | `-1` | spool 目录不自动清理 |
| `maxTransferKBps` | `0` | 传输不限速 |

限额统一由 hub 侧控制，面板「设置」页可改，填 `-1` = 不限制：

| hub 限制 | 默认 | 超了会怎样 |
|---|---|---|
| 每客户端并发 job | **-1（不限制）** | 面板可设正数；设了 `startJob` 会抛「并发任务已达上限」 |
| 单 job 输出 | 50MB | 标记 `truncated` |
| 单次读取 | 256KB | 需要 `offset` 分页 |
| `command` 长度 | 20000 | 直接拒（不可调） |
| job 超时 | 24h | agent 杀进程树，面板可改 -1 |
| 上传单文件 | 2GB | 拒传，面板可改 -1 |

**并发默认不限是有前提的**：`ops_exec_batch` / 多机并行依赖它。改成有限值时，
批量工具会成批失败（不是排队等待），改之前先确认调用方并发度。

**改客户端限制要动两层**：`config.json` 改了还得重启 `OpsHubAgent` 服务才生效，
只改文件不重启等于没改。安装包模板 `agent/config.example.json` 已是 `-1`，新装机器不用手动改。

轮询间隔 1 秒足够，别空转。

---

## 7.1 批量与原子工具（0.1.76 / agent 0.1.25 起）

**能用工具就不要拼多步**，这是这批客户端上最大的效率来源（杭州一台 4.5 小时 304 条命令，
可压到 60~80 条）。

| 工具 | 替代什么 | 硬约束 |
|---|---|---|
| `ops_exec_batch` | 逐条 exec + 轮询 | 单次最多 50 条，`concurrency` 上限 16；每条输出默认只回 8KB |
| `ops_run_script` | write_file → exec → read → delete | 脚本 <= 4MB（`file.write` 上限）；默认执行后删临时文件 |
| `ops_wait` | `Start-Sleep 80` 硬等 | 最长 600s；`type=port` 依赖 `Get-NetTCPConnection`（Win8/2012+） |
| `ops_fetch_url` | 下载到 hub 再 upload 上去 | **需要 agent >= 0.1.25**，老 agent 报 `unknown rpc method: file.fetch` |
| `ops_client_info include=caps` | 反复试错 PS 版本/cmdlet | **需要 agent >= 0.1.25**，老 agent 返回空 caps |

**输出模式**：`outputMode` 三选一——`head-tail`（默认，头尾各留）、`tail`（只看结尾，
排错首选）、`head`。别再用默认模式硬啃 38MB 日志的开头。

**`ops_run_script` 路径不能加引号**：`powershell -File <path>` 经 `cmd /c` 转发时
Go 会再套一层引号，PowerShell 收到 `-File""C:\..""` 直接报「路径中具有非法字符」。
临时文件名是自生成的、无空格，裸路径即可。

**中文脚本必须写 BOM**：PS 5.1 按 ANSI 读无 BOM 文件，中文会乱码。hub 侧对老 agent
会自动回退 `utf-8`（能跑但可能乱码），所以**要正确处理中文就先把 agent 升到 0.1.25**。

**`env` 参数**：`ops_exec` 支持每次传 `env`，但没有跨命令持久化——不要假设下一条命令
还记得上一条的 `cd` 或环境变量，`cwd` / `env` 每条都要传。

---

## 8. 环境结论（ops-hub 在这批客户端上实测）

- **Windows 7 / Server 2008 R2 只能用 Go 1.20.14 构建的 agent**：Go 1.21+ 产物依赖
  `bcryptprimitives.dll!ProcessPrng`，老系统没有该导出，服务装得上但起不来。
  Server 2012 R2 实测 Go 1.24 可跑，两者不要混为一谈 → 见 §8.3。
- 隧道访问公网目标要**客户端** `config.json` 的 `allowPublicTargets: true`；
  hub 的 `tunnel.allowedCidrs` 只是前置条件，两者都要满足。
- 这批学校机器都在运营商/教育网大 NAT 后：无公网 IPv4，**也无公网 IPv6**
  （网卡启用了 IPv6，但无地址、无默认路由）。P2P 打洞实测全失败，别再投入。

### 8.1 `0xC0000142`：agent 在线但任何命令都失败

**现象**：客户端 `status=online`，`ops_exec` 立刻返回 `exitCode=3221225794`
（即 `0xC0000142`），输出为空；连 `hostname`、`echo` 都失败。
文件和读写接口正常，只有起子进程的接口全废。

**原因**：agent 以服务身份运行在 Session 0，该会话的 desktop heap / 窗口站被耗尽
（常见于长期不重启、或有程序在服务会话里反复创建窗口）。**不是** 360 或杀软拦截，
也不是 hub 的问题——升级、重连都正常，只是 `CreateProcess` 失败。

**处置**：远程修不好。需要现场**重启该机器**，或调大
`HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\SubSystems\Windows` 里的
`SharedSection` 第三段。重启前先确认这台机器上没有正在跑的任务。

**这也会让远程升级静默失败**（皖西实测）：升级流程最后要靠 `cmd.exe` 跑
`ops-agent-update.cmd` 完成「备份→替换→`sc start`」，而 `cmd.exe` 同样起不来。
现象是：日志有「升级包校验通过，准备替换并重启」，5 秒后 agent 重新连上，
但 `ops-agent.exe` 大小不变、版本仍是旧版，`ops-agent.exe.new` 一直留在目录里。
**不要据此判断是下载失败或 360 拦截** —— `.new` 的 sha256 和 size 都是对的。

**识别方法**（升级前后都要查，别误判成升级失败）：
```bash
# 单跑一条 echo，exitCode 是 3221225794 就是它
```
已知机器：`皖西经济技术学校`（Server02）。

**0.1.26 起已不能靠远程升级自救**：新版本的替换逻辑不再用 cmd.exe（改成 `os.Rename`
+ SCM `UpdateConfig`），但**执行这段新逻辑的是那份新二进制**。旧版（<=0.1.25）还在跑时，
它仍用旧的 cmd.exe 方案，因此「用旧版把自己换成新版」这一步必须人工做一次。
换完之后，后续升级才真正不依赖子进程。

**免重启修复**：`ops_exec_health` 传 `attemptFix:true` 会调用 `client.fix_session`，
把 `SharedSection` 第三段调到 4096 并注册表落盘。**但该值只在系统启动时读取**，
所以本次会话内仍无法执行命令（`ok` 依旧为 false），必须重启机器才生效。

**现场一条龙修法**（管理员 CMD，`.new` 已在盘上，不需要重新下载）：
```bat
sc stop OpsHubAgent
timeout /t 5
copy /Y "D:\onezServer\other\ops-agent.exe" "D:\onezServer\other\ops-agent.exe.bak-manual"
move /Y "D:\onezServer\other\ops-agent.exe.new" "D:\onezServer\other\ops-agent.exe"
sc start OpsHubAgent
```
通常重启整机后 `0xC0000142` 会自行消失，届时正常走 `ops_agent_upgrade` 即可。

### 8.2 客户端安全软件实测（2026-12 全量扫描）

| 客户端 | 安全软件 | 影响 |
|---|---|---|
| 山东外事大学 | **360 安全卫士**（`ZhuDongFangYu` 主动防御 + `360tray`） | 可能拦 agent 子进程/文件操作 |
| 杭州职业技术大学 | **360 安全卫士 13.0 + 火绒**（`HipsDaemon`），两套主防并存 | 风险最高，双主防 |
| 广州市工贸职业学院 | 360 浏览器/画报（无主防），Defender 实时防护开 | 影响小 |
| 盐城科技职业学院 | **火绒**（`HipsDaemon`）+ Defender 实时开 | 影响小 |
| zhy | 联想电脑管家（火绒引擎）开，Defender 关 | 影响小 |
| 青海柴达木 | 仅 360 压缩，Defender 实时开 | 无影响 |
| 重庆化工-有科云 / 西工大 | 无第三方 AV，Defender 实时防护**关** | 无影响 |
| 冶金职业 | 安全中心不可用、Defender 未安装 | 无防护 |

**排查口径**：先看 `agent.log` 有没有 `agent 退出` / 重连记录；多台同时断线是 hub 侧
（nginx/容器重启），单台反复断才是本地网络或安全软件。**不要看到 360 就往杀软上归因**，
先用 `0xC0000142` 和日志区分。

### 8.3 Windows 7 / Server 2008 R2：agent 必须用 Go 1.20.14 构建

**现象**：`install` 命令返回成功、服务创建成功，但 `sc query` 不是 RUNNING；
手动执行 `ops-agent.exe version` 没有任何输出，进程直接退出。同一台机器换回 0.1.22
（Go 1.20.14 构建）就正常。`隆化县职教中心`（Windows Server 2008 HPC SP1，6.1.7601）实测。

**原因**：0.1.23+ 的发布产物改用 Go 1.24 构建。Go 1.21+ 运行时依赖
`bcryptprimitives.dll!ProcessPrng`，Win7 / Server 2008 R2 没有这个导出，进程在进入
`main` 之前就挂了——不是配置、权限、杀软或安装逻辑的问题。
`go version -m ops-agent.exe` 第一行能看到 `go1.24.0`，`strings` 里能找到
`bcryptprimitives.dll`。

**修法**：Windows 产物固定用 Go 1.20.14 构建，Linux 可用当前 Go。
`scripts/build-agent.sh` 已强制 `GOTOOLCHAIN=go1.20.14` 并在构建后自检；
`scripts/package-agent.sh` 打包前再拦一次含 `bcryptprimitives.dll` 的产物。

**验证**：

```bash
go version -m dist/agent/ops-agent-windows-amd64.exe   # 第一行必须是 go1.20.14
```

到客户端执行 `ops-agent.exe version`，应输出 `ops-hub-agent 0.1.28 (windows/amd64)`。

**同机并行测试**：`install --service-name OpsHubAgentTest` 可另装一个服务；配置里用
不同的 `spoolDir`，先 `reset-id` 生成独立 clientId，避免顶掉正在排障的旧 agent。

### 8.4 远程升级失败回滚（0.1.28 起）

**现象**：旧版点「升级」后，新二进制在目标系统上起不来，服务停掉、agent 永久失联。

**关键实测**：SCM 的失败恢复动作对「服务启动失败」**不触发**。在隆化 Server 2008 R2
上用 `sc failure ... actions= run/0` 配置恢复命令，服务启动返回 1053 后恢复命令没有执行
（`RECOVERY_NOT_FIRED`）。所以不能靠 SCM 回滚，必须用独立看门狗。

**0.1.28 起的两道保护**：

1. **替换前自检**：`handleUpgrade` 下载并校验后，先执行 `ops-agent.exe.new version`；
   起不来就直接删除 `.new`、发 `agent.upgrade.error`，旧进程原样继续跑。
2. **独立看门狗服务**：`applyUpgrade` 在替换前把当前可用 exe 复制成
   `ops-agent.exe.watchdog.exe`，安装并启动 `OpsHubAgentWatchdog` 服务，写状态文件。
   新版本只有在 5 分钟内连上 hub（`hello_ack` 写 `ops-agent.exe.health`）才算健康；
   超时未健康则看门狗停服务、把 `.bak` 还原、更新服务路径并重新启动旧服务。
   健康则保留 `.bak` 作为人工兜底，删除看门狗服务和状态文件。
   看门狗用 `StartAutomatic` + 状态文件，升级窗口内恰好重启也能继续判断。

**注意**：看门狗逻辑在**执行升级的那个版本**里。0.1.22 / 0.1.26 收到升级请求时仍走旧逻辑，
没有回滚；第一次升级到 0.1.28 仍然只能靠「新版本本身兼容」保证。升到 0.1.28 之后，
后续升级才带预检和看门狗回滚。

**验证**（隆化县职教中心实测）：

- 假服务指向无效 exe，看门狗 30s 后还原 `.bak` 并拉起服务，日志
  `rollback ok: restored backup and started old service`。
- 服务 RUNNING + 新 marker 写入后，看门狗提交，日志 `upgrade healthy, commit`，
  状态文件删除、备份保留、看门狗服务删除。
- 过程日志在 `<agent.exe>.upgrade.log`。

---

> 2026-12 起管理界面已迁移到 `web/`（Vue 3 + Ant Design Vue），旧 `public/app.js` / `style.css` / `index.html` 已删除。下面保留历史踩坑原因，当前规则以 `web/README.md` 为准：菜单/路由由 `web/src/modules/index.js` 生成，主内容由 `router-view` 切换，不再需要手写视图隐藏；带输入弹窗使用 `PromptModal.vue`（`a-modal` + 校验），不要用 `Modal.confirm` + `Promise.reject`。

## 9. 管理页面：主视图切换（已踩两次）

**现象**：顶部导航切到某个页面，上一页的内容没消失，两个视图上下叠在一起。

**原因**：`public/app.js` 里除了统一的 `switchView()`，还有地方手工写
`$('xxx-view').classList.add('hidden')` 逐个隐藏。新增视图时那些手工列表不会跟着更新。

已踩过两次：漏了 `proxy-view`，后来加设置页又漏了 `settings-view`。

**规则**：

1. 主视图可见性**只能**通过 `switchView(target)` 控制。
2. 新增视图 = 在 `index.html` 加 `<section id="xxx-view">` + 把 `xxx-view` 加进
   `switchView` 里的 `VIEWS` 数组。两处必须同时改。
3. 不要在任何地方再写 `$('...-view').classList.add/remove('hidden')`。
4. 有测试兜底：`tests/ui-views.test.js` 会检查 `VIEWS` 是否覆盖 html 里所有主视图、
   以及有没有手工隐藏主视图的代码。改完跑 `npm test`。
5. 前端资源用 `?v=` 缓存戳，`app.js` 和 `style.css` 版本号要一致，否则改完浏览器还读旧文件。

### 9.1 切换客户端卡顿（点击后 1~2 秒才高亮）

**现象**：点左侧客户端，界面要等 1~2 秒才切换，期间没有选中反馈；快速连点还会串台。

**原因**：`selectClient()` 先 `await /api/clients/:id?refresh=1`，该接口会向 agent 发
`client.info`。不传 `include` 时 agent 会顺带跑 PowerShell 探测 `caps`
（冷启动 1~2 秒），页面在这段时间里什么都不画。

**修法**：

- 先用 `/api/clients` 的列表缓存设置 `state.selected`、调 `markActiveClient()` 点亮，
  详情、任务、审计并行拉；`refresh=1` 放到后台，不阻塞点击。
- 用 `state.selectSeq` 丢弃过期响应：切走之后才回来的详情/任务/refresh 一律不画。
- 服务端 `GET /api/clients/:id?refresh=1` 改成
  `clientInfo(agent.id, { include: ['disks', 'network', 'cpu'] })`，和 agent 上线时的
  拉取范围一致，不再触发 caps 的 PowerShell 探测。
- 有测试兜底：`tests/client-switch.test.js` 检查 `selectClient` 不同步等 `refresh=1`、
  快速切换有 seq 防护。改完跑 `npm test`。

**验证**：点击到高亮/标题变化 2~3ms，详情 ~40ms；隆化 `refresh=1` 从 1.9s 降到
0.35~1.1s，且已不阻塞界面。

---

## 10. ops-hub 侧安全红线
- 不要 stop / restart 正在跑业务的客户端服务。
- **只删文件不删目录**；不要 `del /s *.log`、`rd /s /q`。
- agent 会拒绝受保护路径（`C:\Windows`、`/`、`/etc`、`/home` 等），不要试图绕过。
- 生产机器优先只读排查，写操作先确认。
- 动作都进 `data/audit.jsonl`，用 `/api/audit` 核对。

---

## 11. 收尾检查单（每次 ops-hub 操作后）

```
□ 测试端口已释放（LISTENING 里没有）
□ 测试进程已退出（按名字查不到）
□ 上传的临时文件已删除
□ 没有遗留 running / queued job
□ 没有动过业务服务
```
