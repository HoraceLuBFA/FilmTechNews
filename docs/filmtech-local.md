# 本地运行与模型配置

站点：影视技术日报 / FilmTechNews。先安装 Node.js 24.11+、PostgreSQL 17 和 npm 依赖，执行 `npm ci`，再按 `.env.example` 创建本地 `.env`。初次配置生成随机管理员密码、会话密钥和图片代理密钥，文件权限设为 0600，禁止提交 Git。

当前预览使用 web 3310、API 3311、PostgreSQL 55440，均绑定本机。数据库为 `filmtech_local`，数据目录 `.data/postgres-local`。环境文件需设置 `SITE_URL=http://127.0.0.1:3310`、`API_BASE_URL=http://127.0.0.1:3311`、`DATABASE_URL=postgres://127.0.0.1:55440/filmtech_local`，API/WEB_HOST 为 127.0.0.1，API/WEB_PORT 分别为 3311/3310。

```bash
npm run build -w @aihot/web
python3 scripts/local.py start
python3 scripts/local.py status
python3 scripts/local.py stop
```

启动脚本负责项目自己的数据库、种子和 API/worker/web。关闭保留数据，不影响其他数据库服务。日志在 `.data/runtime`。后台位于 `/admin`，密码取本地 `.env` 的 `ADMIN_PASSWORD`。

生产采集与生成现由腾讯云独立运行，见 [腾讯云运行](filmtech-cloud.md)。本机旧生产 LaunchAgent 已退出并禁用；此处的本地预览使用独立数据库，不连接生产队列。

## 浏览器预览与故障恢复

2026-10-14 按用户要求恢复本机 Chrome 为默认浏览器；以下日期明确标注的故障与验收记录仅作历史证据，不代表本轮已完成页面验收。

本机 Computer Use、日常页面预览、交互和视觉验收默认使用本机 Google Chrome（`/Applications/Google Chrome.app`，bundle ID `com.google.Chrome`）；按当前工具文档选择实际连接的本机 Chrome 接口，原生控制可通过 `cua.getApp("com.google.Chrome")` 获取应用。先确认预览服务健康，再在新标签打开 `http://127.0.0.1:3310/`；进入页面后核对实际 URL、标题和内容。中文输入优先使用当前接口支持的粘贴方式，再检查输入框与结果页，避免把键盘模拟已执行当成文字已输入。

需要 DOM 自动化、控制台、网络和精确移动视口时，先查询本会话真实可用的浏览器连接，使用支持相应能力的本机 Chrome 接口；不把未列出的 `iab` 作为默认或兜底。缺少所需能力时说明未验收范围，不能把单一 Chrome 验收称为跨浏览器通过。并行测试使用独立受管标签，原生窗口操作避免并发争用，结束时只关闭本任务创建的标签。参考 [ChatGPT 浏览器扩展说明](https://learn.chatgpt.com/docs/chrome-extension)。

原生控制返回 `Sky Computer Use request timed out` 时，先查看应用清单及浏览器连接，区分原生辅助服务超时与扩展断开；Chrome 扩展仍可用时可先完成它支持的验收。确认其他会话没有正在执行原生操作后，可对 `SkyComputerUseService` 做一次正常终止，让桌面应用在下一次请求时重新启动辅助服务，再重新获取应用句柄。只处理该辅助进程，不批量终止 Chrome、桌面应用或其他任务。重启后须重新验收页面读取、点击和截图；如仍失败，按官方排障步骤处理并报告证据边界，避免反复重试。Chrome 有多个连接时按本次清单选择正确的 profile/连接 ID，后续复用该连接；ID 会随会话变化，不固定写死。

2026-10-07 现场修复记录：近期 FilmTechNews 验收日志中，Chrome 原生窗口控制曾超时。Chrome 扩展当时可以读取站点并截图，同时存在两个扩展连接，这是选择时需注意的条件，尚未证明它导致历史失败。对桌面控制辅助进程执行一次 SIGTERM 后，新辅助进程启动，Chrome 原生应用获取约 0.3 秒完成；本地 web 构建及 33 项 HTTP/API/RSS/MCP smoke 检查通过。恢复结果支持辅助服务状态异常的判断，尚未确定内部故障原因或长期复发率；未开展完整移动端及跨浏览器回归。

同日深入排查：安装的辅助程序与桌面应用内置副本的可执行文件 SHA-256 一致（`89ec452b535a74fd5d27390f7c1b9cce25dc61c069d370f9bea1377d97c3d14b`），辅助程序版本为 `26.1001.1001394`，`codesign --verify --deep --strict` 通过。对桌面应用 `26.1002.51308` 的现有代码作只读检查，发现 `MacNativePipeTransport` 请求超时回调移除待响应请求但保留通信连接，`ManagedComputerUseService` 则根据进程存活与可执行路径复用服务，活进程被 invalidation 时仍保留。这是恢复薄弱点的静态证据，可以解释故障持续，但不足以证明首次卡顿的具体原因；未修改厂商程序或信任校验。

用户随后将桌面应用更新为 `26.1002.52244`（本机验证 build `13536`）。更新期间曾短暂出现旧孤儿辅助进程仍持有 socket、新受管辅助进程尚未持有 socket 的重叠，之后旧进程自行退出，新进程接管；不能据此把重叠归因为全部历史超时。新版第一次原生 Chrome 验收明确返回 `ScreenCaptureKit.SCStreamErrorDomain Code=-3801`，提示屏幕捕捉 TCC 被拒绝，需恢复现有系统屏幕录制授权后再验收；更新前的通过不能冒充更新后的通过。

用户完成既有屏幕录制授权调整及应用重开后，Chrome 首次获取成功，但随后的页面操作再次出现原生超时，重建控制会话也超时。现场存在两个相同路径的辅助进程：20:31:28 启动的 PID 110 已脱离桌面程序、父 PID 为 1，仍持有 `computeruse.sock`；20:31:56 启动的 PID 643 是重开的桌面程序子进程，未持有该端点。两份进程采样保存在忽略的 `.data/runtime/computer-use/`。恢复工具按设计拒绝多进程，未发信号。经人工核对签名、路径、UID、父进程、启动时间和本次超时回执后，仅正常终止旧进程；剩余进程没有自行接管端点，随后使用恢复工具和真实回执正常终止该进程，再重建控制会话。这是本次实际观察到的双进程与端点归属异常，支持服务生命周期冲突的判断，仍不能替代全部历史超时的根因证明；不要仅凭父 PID 为 1 判断某进程失效。

恢复后新辅助进程独占控制端点，Chrome 原生获取约 3.1 秒完成，本地 `/all` 栏目点击及截图成功，四轮刷新、完整页面读取与截图全部通过，每轮 598–1221 ms。仅关闭本次 Chrome 测试标签，保留原标签。Chrome 扩展另用独立测试标签验证本地首页读取与截图，测试标签已关闭。此次屏幕捕捉拒绝已消失，且恢复工具的真实超时取证、SIGTERM 和后续 UI 验收路径已实际走通；短期通过不代表厂商服务的生命周期问题已被永久消除。原生浏览器控制依赖同一个辅助服务，切换浏览器不能隔离该故障，需要临时继续开发时可使用仍健康的 Chrome 扩展连接。

恢复工具只在真实原生超时后终止辅助进程。用户随后授权安装 launchd 定时检查，后台任务同样不得按时间无条件重启。手动恢复前先运行 `python3 scripts/computer-use-recover.py status-agent` 查看后台恢复状态，再运行 `python3 scripts/computer-use-recover.py inspect` 核对当前 PID、版本与签名一致性；确认其他会话没有正在执行原生操作后，再运行下述命令，把占位符替换为实际值：

```bash
python3 scripts/computer-use-recover.py recover --pid <当前PID> --evidence <本次session的jsonl路径> --call-id <超时工具回执的call_id>
python3 -W error::ResourceWarning -m unittest discover -s tests -p computer_use_recovery_test.py
```

脚本仅接受本地 Codex session 中对应 `mcp__cua_repl.js` 调用的原生超时原文，失败时间必须晚于当前辅助进程启动；拒绝旧回执、其他错误、多辅助进程、不同二进制及进程身份变化。先将两秒进程采样和最小恢复回执保存在当前用户的 `~/Library/Application Support/ComputerUseRecovery/runtime/`，再只对核对后的辅助进程发 SIGTERM，不强杀、清除浏览器数据或变更权限；早期现场采样仍保留在忽略的 `.data/runtime/computer-use/`。脚本返回 `terminated-awaiting-ui-verification` 后重建 cua_repl 会话，重新获取目标应用，并实际检查页面、点击与截图。恢复脚本现有 24 项测试，覆盖回执类型、时序、进程身份、正常终止和定时检查的关键边界；现场另验证了多进程与旧超时回执会被拒绝，新进程不会为旧故障而重启。项目 typecheck、24 项前端测试及 207 项后端测试通过。后端使用独立空测试库、无真实凭据的测试环境及项目本地 stub，测试库已删除；本地预览的采集、模型和推送开关保持关闭。

出现多个辅助进程时保留人工诊断边界：只读核对每个 PID 的精确可执行路径、UID、父进程、启动时间及控制端点归属，先采样，再结合本次超时决定是否正常终止。不能绕过脚本拒绝条件批量杀进程，也不能按固定时间无条件重启。桌面应用更新或按系统权限提示重开后，重新连接和验收；若再次异常，先记录进程与端点归属。永久修复辅助服务内部生命周期管理需由厂商提供新版，项目不修改签名程序、工具运行时或 TCC 数据库。

`The user changed ...` 或 `Computer Use is not active ...` 要先重新获取应用状态，不能重启服务。`SCStreamErrorDomain -3801` 要在 macOS“隐私与安全性 → 屏幕录制/屏幕与系统音频录制”中检查 **Codex Computer Use** 的既有授权，必要时关闭再开启并按系统提示重启辅助程序；不要用扩大其他应用权限或修改 TCC 数据库代替。官方要求见 [Computer Use 设置说明](https://learn.chatgpt.com/docs/computer-use)。单纯外层 JavaScript 执行超时也不满足脚本的重启条件。

2026-10-07 按用户要求安装定时检查：`~/Library/LaunchAgents/com.lumenghe.computer-use-recovery.plist` 为当前用户的 LaunchAgent，`StartInterval=60`，加载时先检查一次，登录后由 launchd 加载，睡眠期间不执行。它没有 `KeepAlive`，每次检查完成便退出；`state = not running` 与 `last exit code = 0` 是等待下一次定时调用的正常状态。安装脚本位于 `~/Library/Application Support/ComputerUseRecovery/computer-use-recover.py`，Python 用绝对路径调用，不依赖项目目录或 shell 配置。没有安装 root LaunchDaemon，也不替厂商管理辅助程序的启动。

后台只保存日志文件读取位置、调用 ID、时间及恢复状态，不保存对话、页面或截图。首次安装建立读取基线，忽略之前的故障；之后扫描最近一天修改的 Codex session 文件元数据，增量读取新记录。只有工具事件明确为原生 `computerUse`、失败且错误原文完全匹配时才形成候选。候选须在十分钟内并属于当前辅助进程；在可见 Computer Use 调用结束且至少静默 90 秒后才允许恢复，采样结束、发信号前再次检查活动。后续原生成功或其他原生错误会撤销候选，扩展成功不能冒充原生恢复。两次尝试至少间隔 30 分钟，滚动 24 小时最多三次，失败尝试也计入限制；并发锁防止与手动恢复重叠。

服务只观察 Codex session 中可见的调用，不对其他 Harness 或未落盘操作作无活动保证。缺少真实回执、权限错误、多辅助进程、二进制校验失败和状态文件异常均不能自动重启；这些情况查看状态与日志后人工处理。后台只负责取证和正常终止，下一次 Computer Use 请求负责按需启动辅助程序，实际页面验收仍由 Agent 执行。状态文件和采样在上述 `runtime/`，状态变化日志在 `~/Library/Logs/ComputerUseRecovery.log`。

安装验收：plist 校验及 launchd 加载成功，已观察首次检查和至少两次一分钟定时检查，均退出 0、恢复尝试为零，安装副本与项目源码 SHA-256 一致。隔离状态中重放实际历史工具事件，确认原生超时形成候选、后续原生成功撤销候选，未发送信号；条件恢复的自动信号分支由测试覆盖，本次没有制造故障来重启健康进程。24 项恢复工具测试及项目 typecheck、web 构建、24 项前端测试、207 项后端测试、33 项 smoke 检查全部通过。

管理命令如下。卸载只停用本任务并移除其安装文件，保留诊断和日志；更新时先卸载再从项目安装，重新建立读取基线并保留重试限额记录，不修改厂商程序。

```bash
python3 scripts/computer-use-recover.py status-agent
python3 scripts/computer-use-recover.py uninstall-agent
python3 scripts/computer-use-recover.py install-agent
```

## ChatGPT OAuth 试验接入

使用官方 Codex CLI 管理的 ChatGPT 登录，运行 `codex login status` 确认登录。项目不读取或复制 OAuth 令牌，不将 ChatGPT 令牌当作 OpenAI API key。生产长期定时任务宜另行评估官方建议的 API key 接入，OAuth 当前作为用户本人控制的私有试验。参考 [官方认证说明](https://learn.chatgpt.com/docs/auth)、[非交互调用](https://learn.chatgpt.com/docs/non-interactive-mode)。

`CODEX_BRIDGE_TOKEN` 为本地自行生成的随机访问密码，至少 32 字符，与 `LLM_API_KEY` 相同。`LLM_BASE_URL=http://127.0.0.1:3320/v1`，`LLM_MODEL` 和 `CODEX_BRIDGE_MODEL` 均设为 `gpt-5.6-sol`，推理强度为 `medium`，`LLM_EXTRA_JSON={"reasoning_effort":"medium"}`。桥接程序用 `codex exec`，关闭工具、插件、用户项目指令和记忆，使用临时只读工作目录；只接受 system/user 纯文本消息。模型调用仍经过原项目回执、预算和结果验证。用量记录来自 CLI，费用未知，不标为免费或虚构 API 账单。

`python3 scripts/local.py start` 检测到 CODEX_BRIDGE_TOKEN 时同时运行桥接程序；使用普通 OpenAI-compatible API 时不需要该变量。桥接监听器不得代理到公开网站。配置或网络错误的非致命警告不等于调用失败，验收以 `turn.completed`、最终消息和业务 schema 为准；超时或未知结果进入 unknown 回执，30 分钟后可自动恢复一次。当前版本文章的模型请求第二次结果未知时，等待至少两小时，且同服务、同模型在该失败之后已有最近 30 分钟内完成的真实成功请求，才再自动恢复最后一次；第三次未知保留核查，成功阶段继续复用，所有实际请求仍计入预算。

默认保持 `COLLECT_ENABLED=false`、`MODEL_CALLS_ENABLED=false` 和推送阀门关闭。少量真实测试可仅为该命令设置 `MODEL_CALLS_ENABLED=true`，持续采集应在确认试运行后开启。首次回填文章保留原始发布时间，不改成今天新闻。


## 2026-10-26：自愿支持功能本地待确认

按用户确认新增个人微信、支付宝收款码入口，用于支持网站运行与维护，全部内容继续免费开放。核心标题与说明逐字采用用户提供的版本，不附加已删除的下一句。桌面入口位于侧栏底部、主题切换上方；手机入口位于“更多”的“关于”分组；关于页增加简短说明，日报、周报、月报末尾增加轻量文字入口，统一指向 `/support`。

支持页沿用站点现有字体、边框、圆角与主题色，桌面并排展示两码，手机使用原生单选按钮切换渠道；切换在 JavaScript 加载前仍可使用。图片只通过 CSS 调整展示范围，保留黑白码与白色边距，不重新生成二维码。用户上传的两个文件名称与实际内容相反：根目录 `微信收款码.jpg` 实际是支付宝，`支付宝收款码.png` 实际是微信；已按图片及解码内容正确映射至 `industry/brand/support/alipay.jpg`、`wechat.png`。两份站点素材与相应原文件逐字节一致，根目录原件保留不改。保存按钮及“打开原图”均指向同站原图，手机提供保存后从支付应用相册识别的提示。不接入商户支付接口、订单或支付回调，网站不判断是否付款。

本地预览保留运行于 `http://127.0.0.1:3310/support`。本次在忽略目录 `.data/verification/support-20261026/runtime/` 使用已校验官方归档 SHA-256 的 Node 24.22.1，未替换系统默认 Node。本机采集、模型调用、飞书推送和 IndexNow 开关保持关闭；本地数据库与腾讯云生产数据分离。

验收结果：类型检查、web 构建、34 项前端测试、341 项独立空测试库后端测试、68 项 HTTP/API/RSS/MCP smoke 检查通过。后端测试首轮因隔离环境缺少数据库用户名而失败，显式设置测试库用户名后在新的空库重跑全部通过；测试 PostgreSQL 已停止，测试临时目录已清理。Chrome 实际验证桌面 1280 像素、手机 320/390 像素、640/641 像素断点、深浅色外观、支付方式点击与键盘切换、各入口跳转、原图打开及无横向溢出；控制台无错误或警告。手机视口两张二维码截图经 Apple Vision 解码，与原码载荷 SHA-256 一致；原图 HTTP 响应字节也与原件一致。以上不等于实体手机支付应用相册识别或交易验收，微信/支付宝内实际识码与收款仍待用户确认。

恢复入口：文案在 `industry/site.ts` 的 `SUPPORT`；支持页为 `apps/web/app/routes/support.tsx`，手机切换样式为 `apps/web/app/features/support/support.css`，共用报刊入口为 `apps/web/app/features/report/ReportPaper.tsx`。检查日志、原文件备份、二维码解码摘要与截图保存在 `.data/verification/support-20261026/`。下一阶段等待用户审阅本地效果后，再按确认范围部署腾讯云及处理 Git；本次未提交、推送或同步 GitHub，未改动腾讯云。原有 Docker、部署配置、AGENTS 及云端文档的未提交改动已保留，不应混入本功能的发布范围。


2026-10-26 后续确认：用户已批准上线，本轮自愿支持功能已发布至腾讯云，公网 `/support`、各导航入口、桌面与手机视图和二维码资源验收通过，云端内部及公网各 68 项 smoke 通过。本地预览继续保留；生产只替换 web，API、worker、数据库和既有 CA/Node 配置不变。具体发布、回退和 Git 状态见 [腾讯云上线记录](filmtech-cloud.md#2026-10-26-自愿支持功能上线) 及 `.data/verification/support-release-20261026/`。GitHub 按用户要求继续不同步。
