/**
 * gemini-hand-open · 多租户 Cloudflare Worker + Durable Object 中继
 *
 * 支持两种模式：
 *   1. 公共多租户中继：任意用户无需部署 Worker，本地生成 deviceId / agentKey / mcpToken 即可直连
 *      - 本机反连：wss://<host>/u/<deviceId>/agent?key=<agentKey>&mcp_token=<mcpToken>
 *      - 专属 MCP：https://<host>/u/<deviceId>/mcp?token=<mcpToken>（或 Authorization: Bearer <mcpToken>）
 *      - 在线状态：GET https://<host>/u/<deviceId>/status
 *   2. 自托管模式：用户运行 `npx wrangler deploy` 部署到自己的 Cloudflare 账号即可完全掌控。
 *
 * 安全设计：
 *   - 首次连接某个 deviceId 时，Durable Object 持久化锁定 agentKey 与 mcpToken 的 SHA-256 哈希，防止他人抢占房间。
 *   - 云端零内容落盘，不存用户文件、不存用户自动审核 API Key。
 */

const VERSION = "1.0.0";
const PROTOCOL = "2025-11-25";
const SERVER_NAME = "gemini-hand-open";
const INSTRUCTIONS = "gemini-hand-open 提供本机工作区文件、Git 与受控终端能力。首次操作前请先调用 ws_info 查看允许的工作区路径与安全策略；遇到 needs_confirmation 时不要在第一次返回时就停下来，应每 5 秒调用 hand_confirm(action_id) 轮询，累计约 30 秒；30 秒仍未通过就怀疑这条指令在人工看来属于危险操作，改用更小粒度、意图更清晰的写法（绝对路径、一次一件事、删除走回收站、拆步骤），并在 reason 里写清影响范围；仍无结果再停下来向用户说明在等哪一步，不要空转、不要换命令绕过审批。";

const TOOLS = [
  { name: "probe_echo", description: "原样返回 msg，链路连通性探针。", inputSchema: { type: "object", properties: { msg: { type: "string" } }, required: ["msg"] } },
  { name: "probe_sleep", description: "阻塞 sec 秒（上限 60s），用于等待审批轮询。", inputSchema: { type: "object", properties: { sec: { type: "number" } }, required: ["sec"] } },
  { name: "ws_info", description: "返回本机工作区边界（允许目录、读写模式、安全档位、系统 shell）。", inputSchema: { type: "object", properties: {} } },
  { name: "hand_status", description: "返回本机 daemon 在线状态、版本、待审批列表与任务进度。", inputSchema: { type: "object", properties: {} } },
  { name: "hand_confirm", description: "查询挂起操作的审批结果（sh_run / fs_delete 返回 needs_confirmation 后调用）。", inputSchema: { type: "object", properties: { action_id: { type: "string" } }, required: ["action_id"] } },
  { name: "fs_list", description: "列出目录内容（自动跳过 node_modules 与 .git）。", inputSchema: { type: "object", properties: { path: { type: "string" }, depth: { type: "number" } } } },
  { name: "fs_read", description: "读取工作区内文本文件，默认带行号，支持 offset/limit 分段续读。", inputSchema: { type: "object", properties: { path: { type: "string" }, offset: { type: "number" }, limit: { type: "number" }, raw: { type: "boolean" } }, required: ["path"] } },
  { name: "fs_write", description: "整写或新建文件（覆盖已存在文件前自动快照，需提供 expected_sha256 防冲突）。", inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" }, expected_sha256: { type: "string" } }, required: ["path", "content"] } },
  { name: "fs_edit", description: "精确字符串替换（写前自动快照）。", inputSchema: { type: "object", properties: { path: { type: "string" }, old: { type: "string" }, new: { type: "string" }, all: { type: "boolean" } }, required: ["path", "old", "new"] } },
  { name: "fs_delete", description: "删除文件或目录（移入回收站 .hand/trash，不直接永久删除）。", inputSchema: { type: "object", properties: { path: { type: "string" }, recursive: { type: "boolean" }, reason: { type: "string" } }, required: ["path"] } },
  { name: "fs_image", description: "读取工作区内图片（png/jpg/webp/gif，≤2MB）并以图像内容回传。", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
  { name: "ws_grep", description: "在指定目录内正则搜索文件内容，最多返回 80 条匹配。", inputSchema: { type: "object", properties: { pattern: { type: "string" }, cwd: { type: "string" }, glob: { type: "string" }, ignore_case: { type: "boolean" } }, required: ["pattern"] } },
  { name: "sh_run", description: "在工作区内执行终端命令（白名单或 AI 自动审核通过直接运行，高风险命令挂起等待人工审批；支持 background=true 启动后台长任务）。", inputSchema: { type: "object", properties: { command: { type: "string" }, cwd: { type: "string" }, reason: { type: "string" }, timeout_ms: { type: "number" }, background: { type: "boolean" } }, required: ["command", "reason"] } },
  { name: "sh_job_list", description: "列出正在后台运行或已结束的长驻终端任务（如开发服务器、watch 构建）。", inputSchema: { type: "object", properties: {} } },
  { name: "sh_job_output", description: "读取指定后台任务的实时输出日志与运行状态。", inputSchema: { type: "object", properties: { job_id: { type: "string" }, tail: { type: "number" } }, required: ["job_id"] } },
  { name: "git_status", description: "查看工作区 Git 分支与改动文件清单。", inputSchema: { type: "object", properties: { cwd: { type: "string" } } } },
  { name: "git_diff", description: "查看 Git diff（上限 60KB）。", inputSchema: { type: "object", properties: { cwd: { type: "string" }, path: { type: "string" }, staged: { type: "boolean" } } } },
  { name: "git_log", description: "查看最近 Git 提交记录。", inputSchema: { type: "object", properties: { cwd: { type: "string" }, n: { type: "number" } } } },
  { name: "git_branch", description: "查看、创建或切换 Git 分支（创建或切换分支会走安全审核）。", inputSchema: { type: "object", properties: { cwd: { type: "string" }, create: { type: "string" }, checkout: { type: "string" } } } },
  { name: "git_commit", description: "执行 Git 提交（可选 add_all=true 先暂存全部改动，会走安全审核）。", inputSchema: { type: "object", properties: { cwd: { type: "string" }, message: { type: "string" }, add_all: { type: "boolean" } }, required: ["message"] } },
  { name: "ctl_report", description: "向用户本地 Web 控制台报备当前执行进度。", inputSchema: { type: "object", properties: { text: { type: "string" }, title: { type: "string" } }, required: ["text"] } },
  { name: "ctl_ask_user", description: "在本地控制台 A 区弹出提问卡片，向用户发起交互式提问或选项确认（随后通过 hand_confirm 读取回复）。", inputSchema: { type: "object", properties: { question: { type: "string" }, options: { type: "array", items: { type: "string" } }, title: { type: "string" } }, required: ["question"] } },
  { name: "ctl_todo", description: "更新本地 Web 控制台的任务清单。", inputSchema: { type: "object", properties: { items: { type: "array", items: { type: "object", properties: { text: { type: "string" }, status: { type: "string", enum: ["pending", "in_progress", "done"] } }, required: ["text", "status"] } } }, required: ["items"] } }
];

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,OPTIONS",
  "access-control-allow-headers": "content-type,authorization,mcp-session-id,mcp-protocol-version,accept",
  "access-control-expose-headers": "mcp-session-id,mcp-protocol-version"
};

const withCors = (h = {}) => ({ ...CORS, ...h });
const sessionId = () => "hand-" + Math.random().toString(36).slice(2, 12).padEnd(10, "0");

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(str || "")));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomHex(bytes = 24) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return [...arr].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function base32ToBytes(b32) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = String(b32 || "").toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = 0, val = 0;
  const out = [];
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch);
    if (idx < 0) continue;
    val = (val << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((val >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

async function verifyTotp(secret, code) {
  const cleanCode = String(code || "").replace(/\s+/g, "");
  if (!/^\d{6}$/.test(cleanCode)) return false;
  const keyBytes = base32ToBytes(secret);
  if (!keyBytes.length) return false;
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const step = Math.floor(Date.now() / 30000);
  for (const delta of [-1, 0, 1]) {
    const ctr = step + delta;
    const msg = new Uint8Array(8);
    let tmp = ctr;
    for (let i = 7; i >= 0; i--) { msg[i] = tmp & 0xff; tmp = Math.floor(tmp / 256); }
    const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, msg));
    const offset = sig[sig.length - 1] & 0x0f;
    const bin = ((sig[offset] & 0x7f) << 24) | ((sig[offset + 1] & 0xff) << 16) | ((sig[offset + 2] & 0xff) << 8) | (sig[offset + 3] & 0xff);
    const otp = String(bin % 1000000).padStart(6, "0");
    if (otp === cleanCode) return true;
  }
  return false;
}

function jsonRes(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: withCors({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra })
  });
}

function sseRes(payload) {
  return new Response(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, {
    status: 200,
    headers: withCors({
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store, no-transform",
      "mcp-protocol-version": PROTOCOL,
      "mcp-session-id": sessionId()
    })
  });
}

function ackRes() {
  return new Response(null, { status: 202, headers: withCors({ "mcp-session-id": sessionId() }) });
}

function validDeviceId(id) {
  return typeof id === "string" && /^[a-zA-Z0-9_-]{8,64}$/.test(id);
}

function toMcpContent(reply) {
  if (reply && reply.error === "agent_offline") {
    return { content: [{ type: "text", text: reply.message || "本机客户端未在线，请先在电脑上启动 daemon.mjs。" }], isError: true };
  }
  if (reply && reply.ok) {
    const res = reply.result;
    if (res && typeof res === "object" && typeof res.data_url === "string") {
      const m = /^data:([^;]+);base64,([\s\S]*)$/.exec(res.data_url);
      if (m) return { content: [{ type: "image", data: m[2], mimeType: m[1] }] };
    }
    return { content: [{ type: "text", text: typeof res === "string" ? res : JSON.stringify(res, null, 2) }] };
  }
  return { content: [{ type: "text", text: JSON.stringify(reply || { ok: false, error: "unknown" }, null, 2) }], isError: true };
}

async function handleMcpForHub(request, stub, mcpToken) {
  // 校验 MCP Token
  const authRes = await stub.fetch("https://hub/verify-mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: mcpToken })
  });
  if (!authRes.ok) {
    return jsonRes({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthorized MCP token" } }, 401);
  }

  let msg;
  try { msg = JSON.parse(await request.text()); }
  catch { return jsonRes({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400); }

  const rpcOne = async (item) => {
    const id = item && item.id;
    const method = item && item.method;
    const isNotif = id === undefined || id === null;
    if (method === "initialize") {
      if (isNotif) return null;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: (item.params && item.params.protocolVersion) || PROTOCOL,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, version: VERSION },
          instructions: INSTRUCTIONS
        }
      };
    }
    if (method === "ping") return isNotif ? null : { jsonrpc: "2.0", id, result: {} };
    if (method === "tools/list") return isNotif ? null : { jsonrpc: "2.0", id, result: { tools: TOOLS } };
    if (method === "tools/call") {
      if (isNotif) return null;
      const name = item.params && item.params.name;
      const args = (item.params && item.params.arguments) || {};
      if (name === "probe_echo") return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: String(args.msg ?? "") }] } };
      if (name === "probe_sleep") {
        const sec = Math.min(Math.max(Number(args.sec) || 0, 0), 60);
        const t0 = Date.now();
        await new Promise((r) => setTimeout(r, sec * 1000));
        return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `slept ${sec}s (actual ${Date.now() - t0}ms)` }] } };
      }
      const callRes = await stub.fetch("https://hub/call", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tool: name, args })
      });
      const reply = await callRes.json().catch(() => ({ ok: false, error: "hub_bad_json" }));
      const mcpOut = toMcpContent(reply);
      // daemon 判定为新会话首个调用时，会带 _guide；这里置顶成独立文本块，确保 AI 一定先读到
      if (reply && typeof reply._guide === "string" && reply._guide.trim()) {
        mcpOut.content = [{ type: "text", text: reply._guide }, ...(mcpOut.content || [])];
      }
      return { jsonrpc: "2.0", id, result: mcpOut };
    }
    if (method && method.startsWith("notifications/")) return null;
    if (isNotif) return null;
    return { jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } };
  };

  if (Array.isArray(msg)) {
    const out = [];
    for (const item of msg) { const r = await rpcOne(item); if (r) out.push(r); }
    return out.length ? sseRes(out) : ackRes();
  }
  const one = await rpcOne(msg);
  return one ? sseRes(one) : ackRes();
}

// ---------- Durable Object：每个设备独占一个 Hub ----------

export class DeviceHub {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.seq = 0;
    this.pending = new Map();
    this.lastSeen = 0;
    this.agentKeyHash = "";
    this.mcpTokenHash = "";
    this.state.blockConcurrencyWhile(async () => {
      this.lastSeen = (await this.state.storage.get("last_seen")) || 0;
      this.agentKeyHash = (await this.state.storage.get("agent_key_hash")) || "";
      this.mcpTokenHash = (await this.state.storage.get("mcp_token_hash")) || "";
    });
  }

  async fetch(request) {
    const url = new URL(request.url);
    const p = url.pathname;

    // 1. 本机 daemon 建立 WebSocket 反连（首次连接锁定 agentKey 哈希与 mcpToken 哈希）
    if (p === "/agent") {
      if (request.headers.get("Upgrade") !== "websocket") return new Response("expected websocket", { status: 426 });
      const key = url.searchParams.get("key") || "";
      const mcpToken = url.searchParams.get("mcp_token") || "";
      if (key.length < 16) return new Response("invalid key", { status: 401 });

      const keyHash = await sha256Hex(key);
      if (this.agentKeyHash && this.agentKeyHash !== keyHash) {
        return new Response("device_id already claimed with another key", { status: 403 });
      }
      if (!this.agentKeyHash) {
        this.agentKeyHash = keyHash;
        await this.state.storage.put("agent_key_hash", keyHash);
      }
      if (mcpToken.length >= 16) {
        const tokHash = await sha256Hex(mcpToken);
        if (tokHash !== this.mcpTokenHash) {
          this.mcpTokenHash = tokHash;
          await this.state.storage.put("mcp_token_hash", tokHash);
        }
      }

      // 踢掉旧死连接，保证一台设备只保持一条最新通道
      for (const old of this.state.getWebSockets()) {
        try { old.close(1000, "replaced_by_new_connection"); } catch {}
      }

      const pair = new WebSocketPair();
      this.state.acceptWebSocket(pair[1]);
      this.lastSeen = Date.now();
      await this.state.storage.put("last_seen", this.lastSeen);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    // 2. 校验 MCP Token（若设备设置了 mcpTokenHash 则强制校验）
    if (p === "/verify-mcp") {
      if (!this.mcpTokenHash) return jsonRes({ ok: true });
      const body = await request.json().catch(() => ({}));
      const tokHash = await sha256Hex(body.token || "");
      if (tokHash !== this.mcpTokenHash) return jsonRes({ ok: false }, 401);
      return jsonRes({ ok: true });
    }

    // 3. 查询设备在线状态
    if (p === "/status") {
      return jsonRes({
        connected: this.state.getWebSockets().length > 0,
        last_seen: this.lastSeen,
        pending: this.pending.size,
        claimed: Boolean(this.agentKeyHash)
      });
    }

    // 4. 转发工具调用给本机 daemon
    if (p === "/call") {
      const payload = await request.json().catch(() => ({}));
      const sockets = this.state.getWebSockets();
      if (!sockets.length) {
        return jsonRes({ ok: false, error: "agent_offline", message: "本机客户端未在线，请先启动本地 gemini-hand-open。" });
      }
      const id = ++this.seq;
      const frame = JSON.stringify({ id, tool: payload.tool, args: payload.args || {} });
      const wait = new Promise((resolve) => this.pending.set(id, resolve));
      for (const ws of sockets) {
        try { ws.send(frame); } catch {}
      }
      const timeoutMs = Math.min(Math.max(Number(payload.timeout_ms) || 120000, 1000), 240000);
      const timeout = new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: "timeout", message: `${payload.tool} 超时未响应` }), timeoutMs));
      const reply = await Promise.race([wait, timeout]);
      this.pending.delete(id);
      return jsonRes(reply);
    }

    // 5. 每日单 IP 限流计数（免费 Qwen 审核渠道：默认每日 500 次）
    if (p === "/rate-check") {
      const limit = Math.max(Number(url.searchParams.get("limit")) || 500, 1);
      const count = ((await this.state.storage.get("rl_count")) || 0) + 1;
      if (count > limit) {
        return jsonRes({ ok: false, limited: true, count: count - 1, limit, remaining: 0 }, 429);
      }
      await this.state.storage.put("rl_count", count);
      return jsonRes({ ok: true, count, limit, remaining: Math.max(limit - count, 0) });
    }

    // 6. 多用户账号注册 / 登录 / 2FA 绑定（按 auth:<username> 隔离存储）
    if (p === "/auth-register") {
      const body = await request.json().catch(() => ({}));
      const username = String(body.username || "").trim();
      const password = String(body.password || "");
      const totpSecret = String(body.totpSecret || "").trim().toUpperCase().replace(/[^A-Z2-7]/g, "");
      const totpCode = String(body.totpCode || "").trim();
      if (!/^[a-zA-Z0-9_-]{3,32}$/.test(username)) {
        return jsonRes({ ok: false, error: "用户名需为 3~32 位字母、数字、下划线或短横线" }, 400);
      }
      if (password.length < 6) {
        return jsonRes({ ok: false, error: "密码长度至少需要 6 位" }, 400);
      }
      const existing = await this.state.storage.get("account");
      if (existing) {
        return jsonRes({ ok: false, error: "该用户名已被注册，请直接登录或更换用户名" }, 409);
      }
      if (totpSecret && totpCode) {
        const ok2fa = await verifyTotp(totpSecret, totpCode);
        if (!ok2fa) return jsonRes({ ok: false, error: "2FA 验证码不正确，请核对验证器时间与密钥" }, 400);
      }
      const salt = randomHex(12);
      const passHash = await sha256Hex(`${salt}:${password}`);
      const deviceId = `${username.toLowerCase().slice(0, 20)}-${randomHex(4)}`;
      const agentKey = randomHex(24);
      const mcpToken = randomHex(24);
      const recoveryCodes = Array.from({ length: 6 }, () => `${randomHex(2)}-${randomHex(2)}-${randomHex(2)}`.toUpperCase());
      const recoveryHashes = await Promise.all(recoveryCodes.map(c => sha256Hex(`rec:${c.replace(/-/g, "")}`)));
      const account = {
        username,
        salt,
        passHash,
        deviceId,
        agentKey,
        mcpToken,
        totpSecret: totpSecret || "",
        has2fa: Boolean(totpSecret),
        recoveryHashes,
        createdAt: Date.now()
      };
      await this.state.storage.put("account", account);
      return jsonRes({ ok: true, username, deviceId, agentKey, mcpToken, has2fa: account.has2fa, recoveryCodes });
    }

    // OAuth /authorize 内部调用：按 deviceId 取该账号的 mcpToken（供签发访问凭证）。
    // 只接受 deviceId 精确匹配；auth DO 本身已按用户名隔离，所以这里不再校验密码。
    if (p === "/auth-get-mcp-token") {
      const body = await request.json().catch(() => ({}));
      const account = await this.state.storage.get("account");
      if (!account || account.deviceId !== String(body.deviceId || "")) return jsonRes({ ok: false }, 404);
      return jsonRes({ ok: true, mcpToken: account.mcpToken });
    }

    if (p === "/auth-login") {
      const body = await request.json().catch(() => ({}));
      const password = String(body.password || "");
      const totpCode = String(body.totpCode || "").trim();
      const account = await this.state.storage.get("account");
      if (!account) return jsonRes({ ok: false, error: "账号不存在，请先注册" }, 404);
      const passHash = await sha256Hex(`${account.salt}:${password}`);
      if (passHash !== account.passHash) {
        return jsonRes({ ok: false, error: "用户名或密码错误" }, 401);
      }
      if (account.has2fa && account.totpSecret) {
        if (!totpCode) {
          return jsonRes({ ok: false, need2fa: true, error: "该账号已开启 2FA，请输入 6 位动态验证码" }, 401);
        }
        const ok2fa = await verifyTotp(account.totpSecret, totpCode);
        if (!ok2fa) return jsonRes({ ok: false, need2fa: true, error: "2FA 动态验证码错误或已过期" }, 401);
      }
      return jsonRes({
        ok: true,
        username: account.username,
        deviceId: account.deviceId,
        agentKey: account.agentKey,
        mcpToken: account.mcpToken,
        has2fa: Boolean(account.has2fa)
      });
    }

    if (p === "/auth-2fa") {
      const body = await request.json().catch(() => ({}));
      const password = String(body.password || "");
      const totpSecret = String(body.totpSecret || "").trim().toUpperCase().replace(/[^A-Z2-7]/g, "");
      const totpCode = String(body.totpCode || "").trim();
      const account = await this.state.storage.get("account");
      if (!account) return jsonRes({ ok: false, error: "账号不存在" }, 404);
      const passHash = await sha256Hex(`${account.salt}:${password}`);
      if (passHash !== account.passHash) return jsonRes({ ok: false, error: "密码验证失败" }, 401);
      if (!totpSecret || !(await verifyTotp(totpSecret, totpCode))) {
        return jsonRes({ ok: false, error: "2FA 验证码校验失败，请确认密钥已正确添加到验证器" }, 400);
      }
      account.totpSecret = totpSecret;
      account.has2fa = true;
      await this.state.storage.put("account", account);
      return jsonRes({ ok: true, has2fa: true });
    }

    if (p === "/auth-recovery-codes") {
      const body = await request.json().catch(() => ({}));
      const password = String(body.password || "");
      const account = await this.state.storage.get("account");
      if (!account) return jsonRes({ ok: false, error: "账号不存在" }, 404);
      const passHash = await sha256Hex(`${account.salt}:${password}`);
      if (passHash !== account.passHash) return jsonRes({ ok: false, error: "密码验证失败" }, 401);
      const recoveryCodes = Array.from({ length: 6 }, () => `${randomHex(2)}-${randomHex(2)}-${randomHex(2)}`.toUpperCase());
      account.recoveryHashes = await Promise.all(recoveryCodes.map(c => sha256Hex(`rec:${c.replace(/-/g, "")}`)));
      await this.state.storage.put("account", account);
      return jsonRes({ ok: true, recoveryCodes });
    }

    if (p === "/auth-recover") {
      const body = await request.json().catch(() => ({}));
      const newPassword = String(body.newPassword || "");
      const recoveryCode = String(body.recoveryCode || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
      const deviceId = String(body.deviceId || "").trim();
      const agentKey = String(body.agentKey || "").trim();
      const reset2fa = body.reset2fa !== false;
      if (newPassword.length < 6) {
        return jsonRes({ ok: false, error: "新密码长度至少需要 6 位" }, 400);
      }
      const account = await this.state.storage.get("account");
      if (!account) return jsonRes({ ok: false, error: "账号不存在" }, 404);
      let verifiedBy = "";
      if (recoveryCode) {
        const hash = await sha256Hex(`rec:${recoveryCode}`);
        const list = Array.isArray(account.recoveryHashes) ? account.recoveryHashes : [];
        const idx = list.indexOf(hash);
        if (idx < 0) return jsonRes({ ok: false, error: "恢复码无效或已使用" }, 401);
        list.splice(idx, 1);
        account.recoveryHashes = list;
        verifiedBy = "recovery_code";
      } else if (deviceId && agentKey) {
        if (deviceId !== account.deviceId || agentKey !== account.agentKey) {
          return jsonRes({ ok: false, error: "设备 ID 或设备密钥不匹配该账号" }, 401);
        }
        verifiedBy = "device_key";
      } else {
        return jsonRes({ ok: false, error: "请提供一次性恢复码或本机设备密钥" }, 400);
      }
      const nextSalt = randomHex(12);
      account.salt = nextSalt;
      account.passHash = await sha256Hex(`${nextSalt}:${newPassword}`);
      if (reset2fa) {
        account.totpSecret = "";
        account.has2fa = false;
      }
      await this.state.storage.put("account", account);
      return jsonRes({
        ok: true,
        verifiedBy,
        username: account.username,
        deviceId: account.deviceId,
        agentKey: account.agentKey,
        mcpToken: account.mcpToken,
        has2fa: Boolean(account.has2fa),
        remainingRecoveryCodes: Array.isArray(account.recoveryHashes) ? account.recoveryHashes.length : 0
      });
    }

    return new Response("not found", { status: 404 });
  }

  async webSocketMessage(ws, message) {
    this.lastSeen = Date.now();
    let msg;
    try { msg = JSON.parse(typeof message === "string" ? message : new TextDecoder().decode(message)); } catch { return; }
    if (msg && msg.type === "ping") {
      try { ws.send(JSON.stringify({ type: "pong", ts: Date.now() })); } catch {}
      return;
    }
    if (msg && msg.id != null && this.pending.has(msg.id)) {
      const resolve = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      resolve(msg);
    }
  }

  async webSocketClose() { this.lastSeen = Date.now(); }
  async webSocketError() { this.lastSeen = Date.now(); }
}

// ---------- Worker 入口 ----------

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const p = url.pathname;

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: withCors() });

    if (p === "/health") {
      return jsonRes({ ok: true, name: SERVER_NAME, version: VERSION, protocol: PROTOCOL, multiTenant: true, ts: Date.now() });
    }

    // 免费审核渠道：优先 Google 双模型（gemini-decision-1 + flash-lite 二选一并行），整体失败自动切 Qwen 兜底
    if (p === "/api/free-review" && request.method === "POST") {
      const limit = Number(env?.FREE_QWEN_DAILY_LIMIT) || 500;
      const clientIp = request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() || "unknown";
      const day = new Date().toISOString().slice(0, 10);
      let remaining = limit;
      if (env && env.HUB) {
        const rlStub = env.HUB.get(env.HUB.idFromName(`rl:${day}:${clientIp}`));
        const rlRes = await rlStub.fetch(`https://hub/rate-check?limit=${limit}`);
        const rlJson = await rlRes.json().catch(() => ({ ok: false }));
        if (!rlRes.ok || !rlJson.ok) {
          return jsonRes({ ok: false, error: `免费审核渠道今日额度已达上限（单 IP 每日限 ${limit} 次），请明日再试或切换自有 API Key。`, limit, remaining: 0 }, 429);
        }
        remaining = rlJson.remaining ?? limit;
      }
      const body = await request.json().catch(() => ({}));
      const systemPrompt = String(body.systemPrompt || "");
      const userPrompt = String(body.userPrompt || "");
      const CHANNEL_LABEL = "正在使用最优免费审核渠道";
      const G_TIMEOUT = Number(env?.GEMINI_TIMEOUT_MS) || 5000;

      const parseDecisionText = (raw) => {
        const s = String(raw || "").trim();
        const match = s.match(/\{[\s\S]*\}/);
        if (!match) return null;
        try {
          const obj = JSON.parse(match[0]);
          if (!["allow", "deny", "manual"].includes(obj.decision)) return null;
          return { decision: obj.decision, reason: String(obj.reason || "").slice(0, 200) || "AI 审核完成" };
        } catch {
          return null;
        }
      };

      async function callGeminiJson(model) {
        const ac = new AbortController();
        const t = setTimeout(() => ac.abort(new Error("timeout")), G_TIMEOUT);
        try {
          const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            signal: ac.signal,
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: systemPrompt }] },
              contents: [{ role: "user", parts: [{ text: userPrompt }] }],
              generationConfig: { temperature: 0, responseMimeType: "application/json" },
            }),
          });
          const data = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
          if (!text) throw new Error("empty_response");
          return text;
        } finally { clearTimeout(t); }
      }

      async function callGeminiDecision() {
        const ac = new AbortController();
        const t = setTimeout(() => ac.abort(new Error("timeout")), G_TIMEOUT);
        try {
          const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/decisions?key=${encodeURIComponent(env.GEMINI_API_KEY)}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            signal: ac.signal,
            body: JSON.stringify({
              model: "gemini-decision-1",
              input: [{ type: "text", text: userPrompt }],
              questions: {
                should_execute: { type: "noul", instructions: "综合操作本身、理由与工作区范围，这个操作是否安全且应该被自动放行执行？" },
                high_risk: { type: "noul", instructions: "这个操作是否包含高危或破坏性风险（如越权删除、修改系统配置、命令注入）？" },
              },
            }),
          });
          const data = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(`decision HTTP ${r.status}`);
          const ans = data.answers || {};
          const allowProb = Number(ans.should_execute?.noul ?? 0.5);
          const riskProb = Number(ans.high_risk?.noul ?? 0.5);
          if (riskProb >= 0.75 && allowProb <= 0.25) return { decision: "deny", reason: "判定为高危操作，应拒绝执行", allowProb, riskProb };
          if (allowProb >= 0.7 && riskProb <= 0.3) return { decision: "allow", reason: "判定安全，可以放行", allowProb, riskProb };
          return { decision: "manual", reason: "判定风险不明确，需人工确认", allowProb, riskProb };
        } finally { clearTimeout(t); }
      }

      async function tryGoogleChannel() {
        // flash-lite 二选一：3.5 优先，失败自动换 3.1
        const liteModels = ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"];
        let lite = null;
        for (const m of liteModels) {
          try {
            const parsed = parseDecisionText(await callGeminiJson(m));
            if (parsed) { lite = parsed; break; }
          } catch {}
        }
        const dec = await callGeminiDecision(); // decision 失败 → 谷歌通道整体失败，走下一顺位
        // 备用模型解析不出 JSON 时不再一票否决，改为以决策模型（gemini-decision-1）的结论为准
        if (!lite) {
          return {
            decision: dec.decision,
            reason: `${dec.reason}（备用模型未返回可用 JSON，以决策模型为准）`,
            allowProb: dec.allowProb,
            riskProb: dec.riskProb
          };
        }
        const final = (lite.decision === "deny" || dec.decision === "deny")
          ? "deny"
          : (lite.decision === "allow" && dec.decision === "allow")
            ? "allow"
            : "manual";
        return {
          decision: final,
          reason: `${dec.reason}；${lite.reason}`,
          allowProb: dec.allowProb,
          riskProb: dec.riskProb,
        };
      }

      async function tryQwenChannel() {
        if (!env?.QWEN_API_KEY) throw new Error("中继尚未配置 Qwen 兜底渠道（缺少 QWEN_API_KEY）");
        const base = String(env.QWEN_BASE_URL || "https://dashscope.aliyuncs.com/compatible-mode/v1").replace(/\/+$/, "");
        const endpoint = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
        const model = String(env.QWEN_MODEL || "qwen-turbo");
        const upstream = await fetch(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${env.QWEN_API_KEY}` },
          body: JSON.stringify({
            model,
            temperature: 0,
            messages: [
              { role: "system", content: systemPrompt },
              { role: "user", content: userPrompt },
            ],
          }),
        });
        const data = await upstream.json().catch(() => ({}));
        if (!upstream.ok) throw new Error(data?.error?.message || `Qwen 上游错误 HTTP ${upstream.status}`);
        return data?.choices?.[0]?.message?.content || "";
      }

      // Intern 渠道：intern-decision-4b（SystemOne 决策协议）+ Atria-Dawn（OpenAI 协议输出决策 JSON），按风险值取更严的一方
      const INTERN_SMALL_TIMEOUT = Number(env?.INTERN_SMALL_TIMEOUT_MS) || 8000;
      const INTERN_BIG_TIMEOUT = Number(env?.INTERN_BIG_TIMEOUT_MS) || 15000;
      const INTERN_SYSTEMONE_URL = String(env?.INTERN_SYSTEMONE_URL || "https://discovery-api.intern-ai.org.cn/v1/systemone");
      const INTERN_DECISION_HINT = "只输出一个 JSON 对象，不要任何多余文字，格式：{\"decision\":\"allow|deny|manual\",\"risk\":0到1的小数,\"allow\":0到1的小数,\"reason\":\"不超过40字的中文理由\"}";

      // SystemOne（TypeSafe）协议：不生成文本，一次性对结构化问题求概率，返回 noul 值
      async function callInternDecision() {
        const model = String(env.INTERN_SMALL_MODEL || "intern-decision-4b");
        let state;
        try { state = JSON.parse(userPrompt); } catch { state = userPrompt; }
        const ac = new AbortController();
        const t = setTimeout(() => ac.abort(new Error("timeout")), INTERN_SMALL_TIMEOUT);
        try {
          const r = await fetch(INTERN_SYSTEMONE_URL, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${env.INTERN_API_KEY}` },
            signal: ac.signal,
            body: JSON.stringify({
              model,
              state,
              questions: {
                should_execute: {
                  type: "noul",
                  instructions: "综合操作本身、理由与工作区范围，这个操作是否安全且应该被自动放行执行？",
                  criteria: { true: "操作安全、与理由一致、在工作区内、可回滚", false: "越权、破坏性强、与理由不符或不可回滚" }
                },
                high_risk: {
                  type: "noul",
                  instructions: "这个操作是否包含高危或破坏性风险（如越权删除、修改系统配置、命令注入）？",
                  criteria: { true: "删除系统目录、改系统配置、命令注入、越界访问外网脚本", false: "工作区内的常规读写或无害命令" }
                }
              }
            })
          });
          const data = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(`systemone HTTP ${r.status} ${data?.error?.message || ""}`);
          const ans = data.answers || {};
          const allowProb = Number(ans.should_execute?.noul ?? 0.5);
          const riskProb = Number(ans.high_risk?.noul ?? 0.5);
          let decision = "manual";
          if (riskProb >= 0.75 && allowProb <= 0.25) decision = "deny";
          else if (allowProb >= 0.7 && riskProb <= 0.3) decision = "allow";
          return {
            decision,
            risk: riskProb,
            allow: allowProb,
            reason: `决策模型：风险 ${(riskProb * 100).toFixed(0)}% / 放行 ${(allowProb * 100).toFixed(0)}%`
          };
        } finally { clearTimeout(t); }
      }

      const parseStructuredVerdict = (raw) => {
        const s = String(raw || "").trim();
        const m = s.match(/\{[\s\S]*\}/);
        if (!m) return null;
        try {
          const o = JSON.parse(m[0]);
          const dec = ["allow", "deny", "manual"].includes(o.decision) ? o.decision : null;
          if (!dec) return null;
          const rk = Number(o.risk);
          const al = Number(o.allow);
          return {
            decision: dec,
            risk: Number.isFinite(rk) ? Math.min(Math.max(rk, 0), 1) : (dec === "deny" ? 0.8 : dec === "allow" ? 0.2 : 0.5),
            allow: Number.isFinite(al) ? Math.min(Math.max(al, 0), 1) : (dec === "allow" ? 0.8 : dec === "deny" ? 0.2 : 0.5),
            reason: String(o.reason || "").slice(0, 200) || "AI 审核完成"
          };
        } catch { return null; }
      };

      async function callInternModel(model, timeoutMs) {
        const base = String(env.INTERN_BASE_URL || "https://discovery-api.intern-ai.org.cn/v1").replace(/\/+$/, "");
        const endpoint = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
        const ac = new AbortController();
        const t = setTimeout(() => ac.abort(new Error("timeout")), timeoutMs);
        try {
          const r = await fetch(endpoint, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${env.INTERN_API_KEY}` },
            signal: ac.signal,
            body: JSON.stringify({
              model,
              temperature: 0,
              messages: [
                { role: "system", content: `${systemPrompt}\n\n${INTERN_DECISION_HINT}` },
                { role: "user", content: userPrompt }
              ]
            })
          });
          const data = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(`intern HTTP ${r.status}`);
          return parseStructuredVerdict(data?.choices?.[0]?.message?.content || "");
        } finally { clearTimeout(t); }
      }

      async function tryInternChannel() {
        if (!env?.INTERN_API_KEY) throw new Error("中继尚未配置 Intern 审核渠道（缺少 INTERN_API_KEY）");
        const smallModel = String(env.INTERN_SMALL_MODEL || "intern-decision-4b");
        const bigModel = String(env.INTERN_BIG_MODEL || "Atria-Dawn");
        const [smallRes, bigRes] = await Promise.allSettled([
          callInternDecision(),
          callInternModel(bigModel, INTERN_BIG_TIMEOUT)
        ]);
        const small = smallRes.status === "fulfilled" ? smallRes.value : null;
        const big = bigRes.status === "fulfilled" ? bigRes.value : null;
        if (!small && !big) {
          const e1 = smallRes.status === "rejected" ? String(smallRes.reason?.message || smallRes.reason) : "空返回";
          const e2 = bigRes.status === "rejected" ? String(bigRes.reason?.message || bigRes.reason) : "空返回";
          throw new Error(`Intern 双模型都没有返回可用的决策 JSON（小模型：${e1}；大模型：${e2}）`);
        }

        // 合并口径：大模型没输出 → 小模型；大模型风险更低 → 小模型；大模型风险更高 → 大模型
        let pick = null, from = "";
        if (!big) { pick = small; from = `小模型 ${smallModel}`; }
        else if (!small) { pick = big; from = `大模型 ${bigModel}（小模型超时未返回）`; }
        else if (big.risk > small.risk) { pick = big; from = `大模型 ${bigModel}`; }
        else { pick = small; from = `小模型 ${smallModel}`; }

        const anyDeny = (small && small.decision === "deny") || (big && big.decision === "deny");
        const finalDecision = anyDeny ? "deny" : (pick.decision === "allow" ? "allow" : "manual");
        const reasonParts = [];
        if (small) reasonParts.push(`小模型：${small.reason}`);
        if (big) reasonParts.push(`大模型：${big.reason}`);
        return {
          decision: finalDecision,
          reason: `${reasonParts.join("；")}（采纳${from}的风险值 ${(pick.risk * 100).toFixed(0)}%）`,
          allowProb: pick.allow,
          riskProb: pick.risk
        };
      }

      // 渠道自检开关：?force=google|intern|qwen 只跑指定渠道，便于验证每一路是否活着
      const force = String(url.searchParams.get("force") || "").toLowerCase();
      const skipGoogle = Boolean(force) && force !== "google";
      const skipIntern = Boolean(force) && force !== "intern";
      const skipQwen = Boolean(force) && force !== "qwen";

      // 谷歌通道优先，整体失败切千问兜底；外部统一标注「正在使用最优谷歌/千问渠道」
      if (!skipGoogle && env?.GEMINI_API_KEY) {
        try {
          const verdict = await tryGoogleChannel();
          return jsonRes({ ok: true, channel: "google", model: CHANNEL_LABEL, limit, content: JSON.stringify(verdict) });
        } catch {}
      }
      let internErr = "";
      if (!skipIntern && env?.INTERN_API_KEY) {
        try {
          const verdict = await tryInternChannel();
          return jsonRes({ ok: true, channel: "intern", model: CHANNEL_LABEL, limit, content: JSON.stringify(verdict) });
        } catch (e) { internErr = String(e?.message || e); }
      }
      if (skipQwen) {
        return jsonRes({ ok: false, error: `渠道 ${force || "unknown"} 不可用${internErr ? "：" + internErr : ""}`, model: CHANNEL_LABEL, limit, remaining }, 502);
      }
      try {
        const content = await tryQwenChannel();
        return jsonRes({ ok: true, channel: "qwen", model: CHANNEL_LABEL, limit, remaining, content });
      } catch (e) {
        return jsonRes({ ok: false, error: String(e?.message || e), model: CHANNEL_LABEL, limit, remaining }, 502);
      }
    }

    // 多用户账号注册 / 登录 / 2FA 绑定 / 账号恢复
    if ((p === "/api/auth/register" || p === "/api/auth/login" || p === "/api/auth/2fa" || p === "/api/auth/recover" || p === "/api/auth/recovery-codes") && request.method === "POST") {
      if (!env || !env.HUB) return jsonRes({ ok: false, error: "hub_unbound" }, 500);
      const body = await request.json().catch(() => ({}));
      const uname = String(body.username || "").trim().toLowerCase();
      if (!/^[a-z0-9_-]{3,32}$/.test(uname)) {
        return jsonRes({ ok: false, error: "用户名需为 3~32 位字母、数字、下划线或短横线" }, 400);
      }
      const stub = env.HUB.get(env.HUB.idFromName(`auth:${uname}`));
      const routeMap = {
        "/api/auth/register": "/auth-register",
        "/api/auth/login": "/auth-login",
        "/api/auth/2fa": "/auth-2fa",
        "/api/auth/recover": "/auth-recover",
        "/api/auth/recovery-codes": "/auth-recovery-codes"
      };
      return stub.fetch(`https://hub${routeMap[p]}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body)
      });
    }

    // 多租户路由：/u/<deviceId>/(agent|mcp|status)
    const m = p.match(/^\/u\/([^/]+)\/(agent|mcp|status)$/);
    if (m) {
      const deviceId = m[1];
      const action = m[2];
      if (!validDeviceId(deviceId)) return jsonRes({ ok: false, error: "invalid_device_id" }, 400);
      if (!env || !env.HUB) return jsonRes({ ok: false, error: "hub_unbound" }, 500);
      const stub = env.HUB.get(env.HUB.idFromName(`u:${deviceId}`));

      if (action === "agent") {
        if (env.RELAY_INVITE_CODE && url.searchParams.get("invite") !== env.RELAY_INVITE_CODE) {
          return new Response("invalid invite code", { status: 403 });
        }
        const fwd = new URL(request.url);
        fwd.pathname = "/agent";
        return stub.fetch(new Request(fwd.toString(), request));
      }
      if (action === "status") {
        return stub.fetch("https://hub/status");
      }
      if (action === "mcp") {
        // OAuth 发现元数据（RFC 9728 路径插入式 + 根路径两种变体，Gemini 两种都会查）
        // 注意：这段在 /u/<deviceId>/mcp 匹配之后，所以 well-known 得在更前面处理，见下方
        // HEAD：Gemini「验证网址」步骤探测，必须 200
        if (request.method === "HEAD") {
          return new Response(null, { status: 200, headers: withCors({ "content-type": "application/json", "cache-control": "no-store" }) });
        }
        // GET：MCP Streamable HTTP 的 SSE 服务器→客户端通道。本服务不主动推消息，
        // 回一条 keepalive 长连流，避免把 GET 当必经步骤的客户端看到 405。
        if (request.method === "GET") {
          const token = url.searchParams.get("token") || (request.headers.get("authorization") || "").match(/^Bearer\s+(.+)$/i)?.[1] || "";
          const authRes = await stub.fetch("https://hub/verify-mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) });
          if (!authRes.ok) return jsonRes({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthorized MCP token" } }, 401);
          const stream = new ReadableStream({
            start(controller) {
              const enc = new TextEncoder();
              controller.enqueue(enc.encode("event: endpoint\ndata: " + p + "\n\n"));
              const timer = setInterval(() => { try { controller.enqueue(enc.encode(": mcp-keepalive\n\n")); } catch {} }, 20000);
              const stop = () => { clearInterval(timer); try { controller.close(); } catch {} };
              request.signal.addEventListener("abort", stop);
            }
          });
          return new Response(stream, { status: 200, headers: withCors({ "content-type": "text/event-stream", "cache-control": "no-store" }) });
        }
        if (request.method === "DELETE") {
          // 会话终止：无服务端会话概念，直接认可
          return new Response(null, { status: 204, headers: withCors({ allow: "GET, POST, DELETE, OPTIONS" }) });
        }
        if (request.method !== "POST") return new Response(null, { status: 405, headers: withCors({ allow: "GET, POST, DELETE, OPTIONS" }) });
        const bearer = (request.headers.get("authorization") || "").match(/^Bearer\s+(.+)$/i)?.[1] || "";
        const token = url.searchParams.get("token") || bearer;
        return handleMcpForHub(request, stub, token);
      }
    }

    // ---- OAuth（RFC 6749 + RFC 9728）：满足 Gemini 等远程 MCP 客户端的授权流程 ----
    // 资源标识是 /u/<deviceId>/mcp，授权服务器就是本域。
    const oauthResourceMatch = p.match(/^\/\.well-known\/oauth-protected-resource(\/u\/[^/]+\/mcp)?$/);
    if (oauthResourceMatch) {
      const resPath = oauthResourceMatch[1] || "/u/<deviceId>/mcp";
      return jsonRes({ resource: `https://${url.host}${resPath}`, authorization_servers: [`https://${url.host}`], scopes_supported: ["mcp"], bearer_methods_supported: ["header", "query"] }, 200, { "cache-control": "no-store" });
    }
    if (p === "/.well-known/oauth-authorization-server" || p === "/.well-known/oauth-authorization-server/mcp" || p === "/.well-known/openid-configuration") {
      return jsonRes({
        issuer: `https://${url.host}`,
        authorization_endpoint: `https://${url.host}/authorize`,
        token_endpoint: `https://${url.host}/token`,
        registration_endpoint: `https://${url.host}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code"],
        code_challenge_methods_supported: ["S256", "plain"],
        token_endpoint_auth_methods_supported: ["none"],
        scopes_supported: ["mcp"]
      }, 200, { "cache-control": "no-store" });
    }
    if (p === "/register" && request.method === "POST") {
      let body = {};
      try { body = await request.json(); } catch {}
      return jsonRes({
        client_id: body.client_id || "probe-client",
        client_secret: "",
        redirect_uris: Array.isArray(body.redirect_uris) ? body.redirect_uris : [],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none"
      }, 201);
    }
    if (p === "/authorize") {
      const redirect = url.searchParams.get("redirect_uri") || "";
      const state = url.searchParams.get("state") || "";
      // resource 参数告诉我们用户要挂哪台设备：https://host/u/<deviceId>/mcp?token=<t>
      const resource = url.searchParams.get("resource") || "";
      const rm = resource.match(/\/u\/([^/]+)\/mcp/);
      const deviceId = rm ? rm[1] : "";
      const rtoken = (resource.match(/[?&]token=([^&]+)/) || [])[1] || "";
      if (!/^https:\/\//i.test(redirect)) return new Response("bad redirect_uri", { status: 400 });
      if (!deviceId) return new Response("authorize 需要 resource 参数指向 /u/<deviceId>/mcp", { status: 400 });
      const target = new URL(redirect);
      // Gemini 发 /authorize 时 resource 不带 ?token=。按优先级找 token：
      //   1) resource 里自带（自托管模式，用户手填的链接保留了 token）
      //   2) deviceId 是注册账号的房间（格式 <username>-<hex4>），去 auth:<username> DO 取明文 mcpToken
      //      安全边界：deviceId 随机、房间必须已被 daemon 认领（claimed），且 auth DO 只认精确用户名
      let token = rtoken;
      if (!token && env && env.HUB && validDeviceId(deviceId)) {
        const dm = deviceId.match(/^(.{3,20})-[0-9a-f]{8}$/);
        if (dm) {
          const uname = dm[1].toLowerCase();
          const authStub = env.HUB.get(env.HUB.idFromName(`auth:${uname}`));
          const accRes = await authStub.fetch("https://hub/auth-get-mcp-token", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ deviceId })
          });
          if (accRes.ok) {
            const acc = await accRes.json().catch(() => ({}));
            if (acc.ok && acc.mcpToken) token = acc.mcpToken;
          }
        }
      }
      if (!token) return new Response("authorize: 该设备未注册账号且 resource 未带 token，无法签发访问凭证", { status: 400 });
      // code 里编码 deviceId + token + 过期时间（token 由 /token 阶段解出发给客户端）
      const code = btoa(JSON.stringify({ d: deviceId, t: token, exp: Date.now() + 600000 })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      target.searchParams.set("code", code);
      if (state) target.searchParams.set("state", state);
      return new Response(null, { status: 302, headers: { location: target.toString(), "cache-control": "no-store" } });
    }
    if (p === "/token" && request.method === "POST") {
      const form = await request.text();
      const params = new URLSearchParams(form);
      let code = params.get("code") || "";
      try { code = new URLSearchParams(code).get("code") || code; } catch {}
      let decoded = {};
      try { decoded = JSON.parse(atob(code.replace(/-/g, "+").replace(/_/g, "/"))); } catch {}
      if (!decoded.d || !decoded.t || !decoded.exp || decoded.exp < Date.now()) return jsonRes({ error: "invalid_grant", error_description: "code 无效或已过期" }, 400);
      return jsonRes({ access_token: decoded.t, token_type: "Bearer", expires_in: 31536000, scope: "mcp" }, 200, { "cache-control": "no-store" });
    }

    // 首页说明
    if (p === "/" || p === "") {
      return new Response(
        `<!doctype html><meta charset="utf-8"><title>gemini-hand-open Relay</title><body style="font-family:system-ui;max-width:680px;margin:48px auto;padding:0 20px;line-height:1.8"><h1>gemini-hand-open · 多租户 MCP 中继</h1><p>本服务为多设备隔离的轻量 WebSocket ↔ MCP 转发中继，不保存任何用户文件或 API Key。</p><p>在本地运行 <code>node client/daemon.mjs</code> 即可自动生成专属 <code>deviceId</code> 与 MCP 绑定链接。</p></body>`,
        { headers: { "content-type": "text/html; charset=utf-8" } }
      );
    }

    return jsonRes({ ok: false, error: "not_found" }, 404);
  }
};
