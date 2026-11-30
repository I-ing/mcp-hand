# mcp-hand

一个**零依赖、跨平台、多租户**的本地 MCP（Model Context Protocol）桥接工具。任何人都可以在本地 3 分钟启动（没装 Node.js 也能自动拉取便携版运行环境），将自己的工作区安全暴露给 Gemini / Claude / Cursor 等支持远程 MCP 的 AI 客户端。

## 核心特性

- **零门槛一键启动（免手动装环境）**
  - 零第三方 npm 依赖，无需 `npm install`。
  - 双击 `start.cmd`（Windows）或运行 `bash start.sh`（macOS / Linux）时，若本机未检测到 Node.js，脚本会自动从国内镜像站（`npmmirror`）或官方源下载便携版 **Node.js v22.14.0** 到本地 `.runtime/node` 并直接启动。
- **两种公网接入方式，首次打开可视化引导**
  - **免费公网中继（推荐）**：支持账号注册/登录、**TOTP 2FA 双重验证**与**一次性恢复码**；每个账号独占隔离的 Durable Object 房间与专属后缀 MCP 链接，并支持 **OAuth 2.0 自动发现与授权**。
  - **私有自托管**：一行命令将 `worker/worker.mjs` 部署到自己的 Cloudflare Workers，在本地控制台填入自定义中继域名即可实时重连。
- **三档审核模式 × 三通道 AI 引擎**
  - **自动审核**：AI 判定为低风险的操作直接放行，"意图存疑"的才弹审批卡。
  - **AI 辅助（新增）**：AI 照常给出风险评分、判断理由与放行建议，但一条都不自动执行——任何操作都会弹审批卡，由你点确认。
  - **手动审批**：完全关掉 AI 分析，只保留最简单的允许 / 拒绝。
  - **内置免费 Qwen 渠道**：无需自备 API Key，开箱即用（云端按单 IP 每日限流）。
  - **Google AI Studio 双模型**：默认由 `gemini-decision-1` + `gemini-3.5-flash-lite` 并行联合裁决（可在设置中关闭 Decision 模型仅跑单模型）。
  - **OpenAI 兼容接口（BYOK）**：支持 OpenAI、DeepSeek、OpenRouter、Ollama 或任意中转站（自定义 Base URL / API Key / Model）。
  - **本地直连隐私保护**：自备 API Key 仅保存在本机 `hand.config.json`，审核请求从本机直接发出，报错或超时自动安全降级为人工审批。
- **完整 23 个 MCP 工具 + 本地指挥中心**
  - 内置独立本地 Web 控制台（默认 `http://127.0.0.1:8899`，自动弹出浏览器），支持工作区权限管理（`rw`/`ro`）、安全档位切换（`strict`/`balanced`/`relaxed`）、待审批卡片与 A 区提问卡、后台长任务监控以及进度/任务清单本地持久化。

## 目录结构

```text
mcp-hand/
├── client/
│   ├── daemon.mjs          # 零依赖本地守护进程（WS 出站、路径沙箱、快照/回收站、审批与持久化）
│   ├── review-engine.mjs   # AI 审核调度与超时降级引擎
│   ├── reviewer.mjs        # 三通道 AI 自动审核模块（免费 Qwen / Google AI Studio / OpenAI 兼容）
│   └── ui.html             # 内置本地 Web 控制台（默认 http://127.0.0.1:8899）
├── worker/
│   ├── worker.mjs          # 多租户 Cloudflare Worker + Durable Object 中继（含多用户鉴权与 OAuth 2.0）
│   └── wrangler.toml       # Cloudflare Workers 部署配置
├── hand.config.example.json # 配置文件示例（首次启动自动生成 hand.config.json）
├── start.cmd               # Windows 一键启动脚本（自动检测/下载便携版 Node.js）
├── start.sh                # macOS / Linux 一键启动脚本（自动检测/下载便携版 Node.js）
├── package.json
└── README.md
```

## 3 分钟快速上手

### 1. 解压并启动
- **Windows**：双击 `start.cmd`（重复双击会自动替换重启旧实例）
- **macOS / Linux**：在终端执行 `bash start.sh`

启动后会自动打开本地控制台 `http://127.0.0.1:8899`。

### 2. 完成首次接入引导
首次打开页面会弹出接入引导窗口，二选一即可：
1. **免费公网链接（推荐）**：创建用户名与密码（强烈建议妥善保管并开启 2FA + 保存恢复码），或直接登录已有账号，完成后自动获取专属 MCP 链接。
2. **我自己配置公网链接**：填入你自己部署的 Cloudflare Worker 地址，或复制内置引导 Markdown 发给 AI Agent 协助部署。

### 3. 配置工作区与 AI 自动审核
1. **工作区管理**：添加允许 AI 访问的本地目录，并分别指定 `rw`（读写）或 `ro`（只读）权限；默认仅开放 `~/gemini-workspace`。
2. **AI 自动审核**：默认可使用内置免费 Qwen 渠道，也可在「设置 → AI 自动审核」切换为 Google AI Studio 双模型或自定义 OpenAI 兼容接口并点击「测试连接」验证。同一页还能选择三档审核模式：自动审核（低风险放行）、**AI 辅助（每个操作都要你点）**、手动审批（无 AI 分析）。

### 4. 绑定到 MCP 客户端
在控制台顶部复制你的专属 MCP 地址并粘贴到支持远程 Streamable HTTP / SSE MCP 的客户端（如 Gemini、Claude、Cursor 等）中即可开始使用；若需轮换凭证，可在设置中一键重置 Token。

## 内置 23 个 MCP 工具一览

- **文件与搜索（7）**：`fs_list`、`fs_read`、`fs_write`、`fs_edit`、`fs_delete`、`fs_image`、`ws_grep`
- **终端与后台任务（3）**：`sh_run`（支持后台模式）、`sh_job_list`、`sh_job_output`
- **Git 读写（5）**：`git_status`、`git_diff`、`git_log`、`git_branch`、`git_commit`
- **状态、审批与协作（6）**：`ws_info`、`hand_status`、`hand_confirm`、`ctl_report`、`ctl_ask_user`、`ctl_todo`
- **连通探针（2）**：`probe_echo`、`probe_sleep`

## 自托管专属中继（Cloudflare Workers）

1. 登录 Wrangler：
   ```bash
   npx wrangler login
   ```
2. 默认 `worker/wrangler.toml` 已开启 `workers_dev = true`，可直接部署到你的 `*.workers.dev` 域名；如需绑定自定义域名，取消 `routes` 注释并替换为你的域名，同时将 `workers_dev` 改为 `false`。
3. （可选）配置免费 Qwen 审核渠道密钥：
   ```bash
   npx wrangler secret put QWEN_API_KEY -c worker/wrangler.toml
   ```
4. 一键部署：
   ```bash
   npm run deploy:worker
   ```
5. 在本地控制台将「中继地址」改为你的 Worker 域名保存即可自动重连。

## 安全机制说明

- **Google 通道不再被备用模型拖死（v1.0.8）**：`gemini-decision-1` 判「安全可放行」时，如果 `flash-lite` 那一路没返回可解析的 JSON，过去会被兜底成 `manual` 一票否决，导致安全操作也天天转人工。现在改成以决策模型的结论为准，理由里会标注「备用模型未返回可用 JSON，以决策模型为准」。实测安全类用例从 `manual` 恢复为 `allow`，危险类仍稳定 `deny`。
- **免费审核渠道三顺位（v1.0.5 新增，v1.0.7 改用 SystemOne 协议）**：① Google 双模型（`gemini-decision-1` + `gemini-3.5-flash-lite`）→ ② Intern 决策通道（`intern-decision-4b` + `Atria-Dawn`）→ ③ Qwen 兜底。Intern 这一路是两个协议混用：小模型 `intern-decision-4b` 走 **SystemOne（TypeSafe）协议** `POST /v1/systemone`，提交 `state` + `noul` 问题（必须带 `true`/`false` 的 `criteria`），直接拿回风险/放行概率，不生成文本、实测 0.3 秒级；大模型 `Atria-Dawn` 走 OpenAI 协议 `/v1/chat/completions` 并要求输出决策 JSON。合并口径：**大模型没输出就听小模型；大模型风险值比小模型低就听小模型；比小模型高就听大模型**（永远取更严的一方），只要任一方给出 `deny`，最终就是 `deny`。注意 `intern-decision-4b` **不能**走 `/v1/chat/completions`（会 404），它只认 SystemOne 协议。渠道自检可用 `POST /api/free-review?force=google|intern|qwen`。
- **首次调用下发使用说明（v1.0.4 新增）**：每个新会话的第一次工具调用，返回里会先附一份使用说明，教 AI 怎么在这个人机协作环境里干活。核心两条：遇到审批不要停住，每 5 秒用 `hand_confirm` 轮询、累计约 30 秒；30 秒仍没通过，先怀疑自己这条指令在人工看来像危险操作，改成更小粒度、意图更清晰的写法再试。相关口径同时写进了 MCP `initialize` 的 `instructions` 与 `needs_confirmation` 的 `hint`，三层兜底。
- **AI 判拒才二次确认（v1.0.2 新增，重点）**：是否二次确认完全取决于 AI 的结论——AI 判定「意图不一致 / 高风险 / 审核失败」时，卡片标红并弹出确认层，要再看一遍命令再点一次；AI 判定可以放行时，哪怕是删除命令也只点一次就执行。**AI 拒绝的操作永远不会被自动放行**，也不进「本会话免审」。
- **默认 AI 自动审批走免费通道（v1.0.3）**：全新安装默认 `autoApprove: true` + `reviewMode: "auto"` + 内置 `free_qwen` 免费审核通道，开箱即用，不用自己填 Key。AI 一般 3 秒内审完；只有它拿不准或判定有风险时，才会把决定权交回给你。想要每一次都人工点，把审批模式切到「手动审批」即可。
- **桌面系统通知（v1.0.3 新增）**：AI 审核不通过、或需要你手动审批时，浏览器弹系统通知，点一下通知直接跳回本地面板并高亮那一条待审批事项。首次使用在面板上点「开启通知」授权即可。
- **审批卡出现的时机**：不是每次调用工具都弹。AI 调用白名单内工具（读写工作区文件等）会静默执行；只有调用**非白名单命令、运行终端**这类操作，本地面板才弹审批卡。
- **账号与房间隔离**：每个用户独占独立的 Durable Object 房间，支持加盐密码哈希、RFC 6238 TOTP 2FA、一次性恢复码与 Token 哈希校验，防止房间被抢占。
- **严格路径沙箱**：所有文件与命令操作均校验真实路径（防 `..` 与符号链接越界），`ro` 目录禁止任何写入与命令执行。
- **自动快照与软删除**：覆盖文件前自动备份至 `.hand/snapshots/`；删除文件统一移入 `.hand/trash/` 回收站；操作日志写入 `.hand/audit/`。
- **仅监听本机**：本地 Web 控制台严格绑定 `127.0.0.1`，不向局域网暴露。
