#!/usr/bin/env node
/**
 * gemini-hand-open · 通用多用户跨平台本机守护端（零外部依赖，需要 Node 20+）
 *
 * 功能：
 *  1. 首次运行自动生成 hand.config.json（随机 deviceId / agentKey / mcpToken）
 *  2. 出站 WebSocket 连接公共或自建中继（本机零公网入站端口）
 *  3. 内置本地 Web 控制台（默认 http://127.0.0.1:8899）：配置工作区、自动审核、一键复制 MCP 地址、实时审批
 *  4. 安全沙箱：工作区路径白名单（rw/ro）、写前快照、删除进回收站、审计日志、持久化审批历史
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import crypto from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { reviewAction, testReviewer } from "./reviewer.mjs";
import { runAiReview } from "./review-engine.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(HERE, "..");
const VERSION = "1.0.0";
const CFG_FILE = path.join(ROOT_DIR, "hand.config.json");
const HAND_DIR = path.join(ROOT_DIR, ".hand");
const AUDIT_DIR = path.join(HAND_DIR, "audit");
const SNAP_DIR = path.join(HAND_DIR, "snapshots");
const TRASH_DIR = path.join(HAND_DIR, "trash");
const HISTORY_FILE = path.join(HAND_DIR, "history.json");

// 新会话首次调用工具时下发的使用说明（20 分钟内无调用视为新会话）
const USAGE_GUIDE = [
  "【mcp-hand 使用说明 · 本会话首次调用时下发】",
  "",
  "你现在操作的不是沙箱，而是一台真实电脑：工作区文件、Git 仓库、本机终端。以下当硬规则执行。",
  "",
  "一、动手前先看清边界",
  "先调 ws_info，确认允许的目录、读写模式、安全档位和 shell 类型。不要读写工作区之外的路径，也不要把文件复制到工作区外再操作。",
  "",
  "二、会触发人工审批的动作",
  "fs_delete（删除）、sh_run（执行命令）、git_commit / git_branch 等会挂起等待本机用户审批，返回里出现 needs_confirmation 和一个 action_id。这不是失败，是流程的一部分。",
  "",
  "三、等待审批时不要立刻停下",
  "正确做法：拿到 action_id 后，每 5 秒调一次 hand_confirm(action_id) 查询，累计轮询约 30 秒（大约 6 次）。",
  "- 通过：拿到结果，直接继续下一步。",
  "- 期间可以用 ctl_report 说一句「正在等待你确认删除 X」，让本机面板能看到你在等什么，审批会快很多。",
  "- 不要重复提交同一条命令催审批，那只会堆出一排待审批卡片。",
  "",
  "四、30 秒还没通过，先怀疑自己",
  "连续轮询满 30 秒仍无结果，默认假设：这条指令在人工眼里看起来危险。按顺序自查：",
  "1) 是不是碰了工作区外的路径，或用了穿透路径（C:\\Windows、/etc、~/AppData 之类）？",
  "2) 是不是一条命令做了太多件事（删除 + 改配置 + 下载 + 重启服务）？拆成单步。",
  "3) 删除是不是太宽（整个目录、通配符、递归）？改成先列出目标再删具体文件，或改用移动到 .hand/trash。",
  "4) 是不是从网络拉脚本直接执行（curl | sh、iwr | iex）？改成先下载、读内容、再决定。",
  "5) 命令里是不是变量拼接、管道套管道，人读不出它到底会做什么？改成一条能一眼读懂的命令。",
  "6) reason 是不是只写了「执行命令」？写清目的、影响的文件、能否回滚。",
  "",
  "五、30 秒之后的收尾",
  "仍然没结果就停下来，明确告诉用户：「我在等第 N 步的确认，命令是 …，它可能会 …，如果你觉得该换个做法我可以改」。不要空转、不要静默干等、不要换一条等价命令绕过审批。",
  "",
  "六、改文件、删文件优先用内置工具，不要动用终端",
  "- 改文件用 fs_write / fs_edit，删文件用 fs_delete，列目录用 fs_list，读文件用 fs_read。",
  "- 只有走这些内置工具，才会生成写前快照、删除才会进回收站：删错了能还原，改错了能回滚。",
  "- 用 sh_run 跑 rm / del / mv / 重定向覆盖这类命令，会绕过快照和软删除，删掉就是真删掉，改错就找不回来。",
  "- 所以除非内置工具确实做不到（编译、跑测试、git、启动服务、批量清理），否则一律用内置工具。",
  "",
  "七、其他常用姿势",
  "- 提问用 ctl_ask_user，进度用 ctl_report，任务清单用 ctl_todo。",
  "- 开发服务器、watch 构建这类长任务用 sh_run 的 background=true，再用 sh_job_output 拉日志。",
  "- 大文件分段读用 fs_read 的 offset/limit；整写前先用 fs_read 拿 expected_sha256 防覆盖。"
].join("\n");
const SESSION_GAP_MS = 20 * 60 * 1000;

// -------- 快照 / 回收站占用看护（超过 1 GB 时在下一次工具调用提醒 AI 用终端清理） --------
const GUARD_LIMIT_BYTES = 1024 * 1024 * 1024;
const GUARD_RECHECK_MS = 15000;
let guardCache = { at: 0, bytes: 0 };

function dirBytes(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = path.join(cur, e.name);
      try {
        if (e.isDirectory()) stack.push(p);
        else total += fs.statSync(p).size;
      } catch {}
    }
  }
  return total;
}

function guardBytes() {
  const now = Date.now();
  if (now - guardCache.at < GUARD_RECHECK_MS) return guardCache.bytes;
  let bytes = 0;
  try { bytes = dirBytes(SNAP_DIR) + dirBytes(TRASH_DIR); } catch {}
  guardCache = { at: now, bytes };
  return bytes;
}

function guardNotice() {
  const bytes = guardBytes();
  if (bytes < GUARD_LIMIT_BYTES) return "";
  const gb = (bytes / 1024 / 1024 / 1024).toFixed(2);
  return [
    `【存储提醒 · 快照与回收站已占用 ${gb} GB，超过 1 GB 上限】`,
    "回滚快照和回收站是兜底手段，不是长期仓库。这一次请顺手处理掉，按顺序来：",
    `1) 先调 sh_run 用终端看占用（这一步必须用终端，内置工具没有批量统计和清理能力）：`,
    `   - Windows：dir /s .hand\\snapshots 与 dir /s .hand\\trash`,
    `   - Unix：du -sh .hand/snapshots .hand/trash`,
    "2) 清掉过期的快照和回收站项，保留最近仍需回滚的几条；清理属于删除操作，会被审批，reason 里写清删的是什么、影响哪些回滚点。",
    "3) 不要为了省空间把用户刚删、还在犹豫的东西一起清掉；拿不准就先只清最旧的。",
    "4) 处理完用 ctl_report 汇报释放了多少空间。"
  ].join("\n");
}

let lastToolCallAt = 0;
const PROGRESS_FILE = path.join(HAND_DIR, "progress.json");

for (const d of [HAND_DIR, AUDIT_DIR, SNAP_DIR, TRASH_DIR]) fs.mkdirSync(d, { recursive: true });

const IS_WIN = process.platform === "win32";
const SHELL = IS_WIN
  ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
  : "/bin/bash";
const SHELL_NOTE = IS_WIN
  ? "Windows PowerShell：多条命令用 ; 分隔，不要用 && 或 bash 语法。"
  : "bash：支持 && || ; 管道。";

// ---------------- 配置读写与自动初始化 ----------------

function defaultConfig() {
  return {
    relayUrl: "https://gemini.mcjf.site",
    inviteCode: "",
    setupDone: false,
    authMode: "", // "free_cloud" | "self_host"
    username: "",
    has2fa: false,
    deviceId: "dev-" + crypto.randomBytes(6).toString("hex"),
    agentKey: crypto.randomBytes(24).toString("hex"),
    mcpToken: crypto.randomBytes(24).toString("hex"),
    uiPort: 8899,
    tier: "balanced",
    betaMode: false,
    betaConfig: {
      dshPath: "",
      dshDebugPort: 9222,
      dshQuotaUrl: "",
      stationUrl: "http://127.0.0.1:7788",
      bridgeUrl: ""
    },
    roots: [{ path: path.join(os.homedir(), "gemini-workspace"), mode: "rw" }],
    autoApprove: true,
    reviewMode: "auto",
    maxRisk: 0.4,
    aiReview: {
      enabled: true,
      provider: "free_qwen", // "" | "free_qwen" | "gemini" | "openai" | "off"
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: "",
      model: "gemini-3.5-flash-lite",
      useDecisionModel: true,
      decisionModel: "gemini-decision-1",
      systemPrompt: "",
      timeoutMs: 15000
    }
  };
}

function loadConfig() {
  if (!fs.existsSync(CFG_FILE)) {
    const cfg = defaultConfig();
    fs.mkdirSync(cfg.roots[0].path, { recursive: true });
    fs.writeFileSync(CFG_FILE, JSON.stringify(cfg, null, 2) + "\n", "utf8");
    return cfg;
  }
  const parsed = JSON.parse(fs.readFileSync(CFG_FILE, "utf8"));
  return {
    ...defaultConfig(),
    ...parsed,
    aiReview: { ...defaultConfig().aiReview, ...(parsed.aiReview || {}) },
    betaConfig: { ...defaultConfig().betaConfig, ...(parsed.betaConfig || {}) }
  };
}

let CFG = loadConfig();

function saveConfig(next) {
  CFG = next;
  const tmp = `${CFG_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(CFG, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, CFG_FILE);
}

function getRoots() {
  return (CFG.roots || [])
    .filter((r) => r && r.path)
    .map((r) => ({ path: path.resolve(r.path), mode: r.mode === "ro" ? "ro" : "rw" }));
}

function mcpEndpointUrl() {
  const base = String(CFG.relayUrl || "https://gemini.mcjf.site").replace(/\/+$/, "");
  // legacyMode：复用单租户中继（如 gemini-hand-v2），MCP 端点固定为 /mcp，鉴权靠中继侧 AGENT_KEY
  if (CFG.legacyMode) return `${base}/mcp`;
  return `${base}/u/${CFG.deviceId}/mcp?token=${CFG.mcpToken}`;
}

// ---------------- 审计、历史、状态 ----------------

const nowIso = () => new Date().toISOString();
const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

function audit(ev) {
  try {
    fs.appendFileSync(path.join(AUDIT_DIR, `${nowIso().slice(0, 10)}.jsonl`), JSON.stringify({ ts: nowIso(), ...ev }) + "\n");
  } catch {}
}

// ---------------- 统一记录存储：autoLogs / history / reports / todos 全量持久化 ----------------

const LOG_CAPS = { autoLogs: 300, history: 500, reports: 200, todos: 100 };

const store = (() => {
  let d = null;
  try { d = JSON.parse(fs.readFileSync(HISTORY_FILE, "utf8")); } catch {}
  if (Array.isArray(d)) d = { history: d }; // 旧版 history.json 为纯数组，迁移
  d = d && typeof d === "object" ? d : {};
  let prog = {};
  try { prog = JSON.parse(fs.readFileSync(PROGRESS_FILE, "utf8")); } catch {}
  return {
    autoLogs: Array.isArray(d.autoLogs) ? d.autoLogs : [],
    history: Array.isArray(d.history) ? d.history : [],
    reports: Array.isArray(d.reports) ? d.reports : (Array.isArray(prog.reports) ? prog.reports : []),
    todos: Array.isArray(d.todos) ? d.todos : (Array.isArray(prog.todos) ? prog.todos : []),
  };
})();

let autoLogs = store.autoLogs;
let history = store.history;
let reports = store.reports;
let todos = store.todos;

function saveStore() {
  try {
    const tmp = `${HISTORY_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({
      autoLogs: autoLogs.slice(0, LOG_CAPS.autoLogs),
      history: history.slice(0, LOG_CAPS.history),
      reports: reports.slice(0, LOG_CAPS.reports),
      todos: todos.slice(0, LOG_CAPS.todos),
    }, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, HISTORY_FILE);
  } catch {}
}

function pushHistory(entry) {
  history.unshift({ ts: nowIso(), ...entry });
  history = history.slice(0, LOG_CAPS.history);
  saveStore();
}

function pushAutoLog(entry) {
  autoLogs.unshift(entry);
  autoLogs = autoLogs.slice(0, LOG_CAPS.autoLogs);
  saveStore();
}

function saveProgress() { saveStore(); }
let actionSeq = 0;
const pendingActions = new Map(); // id -> { id, kind, tool, command, path, cwd, reason, title, question, options, createdAt, status, result, exec }
let jobSeq = 0;
const bgJobs = new Map(); // job_id -> { id, pid, command, cwd, status, code, stdout, stderr, startedAt, endedAt }
let wsClient = null;
let wsConnected = false;
let wsLastError = "";

// ---------------- 工作区沙箱校验 ----------------

function resolveSafePath(rawPath, needWrite = false) {
  const roots = getRoots();
  if (!roots.length) throw new Error("尚未配置任何工作区目录，请在本地控制台添加允许访问的文件夹。");
  const target = rawPath ? path.resolve(roots[0].path, rawPath) : roots[0].path;
  const matched = roots.find((r) => {
    const rel = path.relative(r.path, target);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  });
  if (!matched) {
    throw new Error(`路径越界：${target}。允许的工作区：${roots.map((r) => `${r.path} (${r.mode})`).join(", ")}`);
  }
  if (needWrite && matched.mode !== "rw") {
    throw new Error(`目录为只读模式 (ro)，拒绝写入：${target}`);
  }
  return target;
}

function snapshotFile(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const name = `${Date.now()}-${path.basename(filePath)}`;
  const dest = path.join(SNAP_DIR, name);
  fs.copyFileSync(filePath, dest);
  return dest;
}

// ---------------- 命令白名单与执行 ----------------

const SAFE_CMD_RE = /^(node\s+--check|node\s+-v|node\s+--version|npm\s+-v|npm\s+test|git\s+(status|log|diff|branch)|ls|dir|pwd|whoami|echo)\b/i;
const DANGEROUS_TOKENS = /[|&`<>]|\$\(|rm\s+-rf|del\s+\/s|format\s+|shutdown|reg\s+(add|delete)/i;

function isAutoSafeCommand(cmd) {
  const s = String(cmd || "").trim();
  if (!s || DANGEROUS_TOKENS.test(s)) return false;
  return SAFE_CMD_RE.test(s);
}

function runShell(command, cwd, timeoutMs = 20000) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const args = IS_WIN ? ["-NoProfile", "-Command", command] : ["-lc", command];
    const child = spawn(SHELL, args, { cwd, windowsHide: true });
    let stdout = "", stderr = "", killed = false;
    const timer = setTimeout(() => {
      killed = true;
      try { child.kill(); } catch {}
    }, Math.min(Math.max(Number(timeoutMs) || 20000, 1000), 60000));

    child.stdout.on("data", (d) => { if (stdout.length < 200000) stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { if (stderr.length < 200000) stderr += d.toString("utf8"); });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        stdout,
        stderr: killed ? `${stderr}\n[timeout after ${timeoutMs}ms]` : stderr,
        code: killed ? -1 : (code ?? 0),
        duration_ms: Date.now() - t0
      });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ stdout, stderr: String(err.message || err), code: -1, duration_ms: Date.now() - t0 });
    });
  });
}

function startBgJob(command, cwd) {
  const id = `job_${++jobSeq}`;
  const args = IS_WIN ? ["-NoProfile", "-Command", command] : ["-lc", command];
  const child = spawn(SHELL, args, { cwd, windowsHide: true });
  const job = {
    id,
    pid: child.pid || null,
    command,
    cwd,
    status: "running",
    code: null,
    stdout: "",
    stderr: "",
    startedAt: nowIso(),
    endedAt: null
  };
  bgJobs.set(id, job);
  child.stdout.on("data", (d) => {
    job.stdout += d.toString("utf8");
    if (job.stdout.length > 200000) job.stdout = job.stdout.slice(-200000);
  });
  child.stderr.on("data", (d) => {
    job.stderr += d.toString("utf8");
    if (job.stderr.length > 200000) job.stderr = job.stderr.slice(-200000);
  });
  child.on("close", (code) => {
    job.status = "exited";
    job.code = code ?? 0;
    job.endedAt = nowIso();
  });
  child.on("error", (err) => {
    job.status = "error";
    job.stderr += `\n${err.message || err}`;
    job.endedAt = nowIso();
  });
  return { job_id: job.id, pid: job.pid, command: job.command, cwd: job.cwd, status: job.status, startedAt: job.startedAt };
}

// ---------------- 工具分发 ----------------

async function handleTool(tool, args = {}) {
  try {
    if (tool === "ws_info") {
      return {
        ok: true,
        result: {
          version: VERSION,
          host: os.hostname(),
          platform: `${process.platform} ${os.release()}`,
          roots: getRoots(),
          tier: CFG.tier,
          shell: SHELL,
          shell_note: SHELL_NOTE,
          ai_review: CFG.aiReview.enabled ? `${CFG.aiReview.provider} (${CFG.aiReview.model})` : "off",
          ui_url: `http://127.0.0.1:${CFG.uiPort}`
        }
      };
    }

    if (tool === "hand_status") {
      return {
        ok: true,
        result: {
          version: VERSION,
          connected: wsConnected,
          pending: [...pendingActions.values()].filter((a) => a.status === "pending").map(({ id, tool: t, command, path: p, reason }) => ({ id, tool: t, command, path: p, reason })),
          todos,
          recent_reports: reports.slice(0, 5)
        }
      };
    }

    if (tool === "hand_confirm") {
      const a = pendingActions.get(String(args.action_id || ""));
      if (!a) return { ok: false, error: "not_found", message: "未找到对应的审批记录" };
      if (a.status === "pending") return { ok: true, result: { action_id: a.id, status: "pending", message: "仍在等待用户在本地控制台点击允许或拒绝" } };
      return { ok: true, result: { action_id: a.id, status: a.status, result: a.result } };
    }

    if (tool === "ctl_report") {
      const item = { ts: nowIso(), title: String(args.title || "").slice(0, 80), text: String(args.text || "").slice(0, 1000) };
      reports.unshift(item);
      reports = reports.slice(0, 60);
      saveProgress();
      audit({ tool, ...item });
      return { ok: true, result: { delivered: true, ui: `http://127.0.0.1:${CFG.uiPort}` } };
    }

    if (tool === "ctl_todo") {
      todos = Array.isArray(args.items) ? args.items.slice(0, 50) : [];
      saveProgress();
      return { ok: true, result: { count: todos.length } };
    }

    if (tool === "ctl_ask_user") {
      const question = String(args.question || "").trim();
      if (!question) return { ok: false, error: "empty_question", message: "question 不能为空" };
      const options = Array.isArray(args.options) ? args.options.map((x) => String(x)).filter(Boolean).slice(0, 8) : [];
      const title = String(args.title || "需要你的确认").slice(0, 80);
      const id = `q${++actionSeq}`;
      pendingActions.set(id, {
        id,
        kind: "question",
        tool,
        title,
        question,
        options,
        reason: title,
        createdAt: nowIso(),
        status: "pending",
        result: null,
        exec: null
      });
      return {
        ok: false,
        error: "needs_confirmation",
        message: "已在本地控制台 A 区弹出提问卡片，等待用户回复",
        action_id: id,
        where: `http://127.0.0.1:${CFG.uiPort}`,
        hint: "用户回复后，请调用 hand_confirm(action_id) 获取回答。每 5 秒查一次、累计约 30 秒；30 秒仍无回复就停下来换一种问法，或直接用文字向用户说明，不要空转。"
      };
    }

    if (tool === "fs_list") {
      const dir = resolveSafePath(args.path || "", false);
      const maxDepth = Math.min(Math.max(Number(args.depth) || 1, 1), 3);
      const entries = [];
      const walk = (cur, d, prefix) => {
        for (const dirent of fs.readdirSync(cur, { withFileTypes: true })) {
          if (dirent.name === "node_modules" || dirent.name === ".git") continue;
          const full = path.join(cur, dirent.name);
          const rel = prefix ? path.join(prefix, dirent.name) : dirent.name;
          const st = fs.statSync(full);
          entries.push({ name: rel, type: dirent.isDirectory() ? "dir" : "file", size: st.size, mtime: st.mtime.toISOString() });
          if (dirent.isDirectory() && d < maxDepth && entries.length < 400) walk(full, d + 1, rel);
          if (entries.length >= 400) break;
        }
      };
      walk(dir, 1, "");
      return { ok: true, result: { path: dir, count: entries.length, entries } };
    }

    if (tool === "fs_read") {
      const fp = resolveSafePath(args.path, false);
      const raw = fs.readFileSync(fp);
      const text = raw.toString("utf8");
      const allLines = text.split(/\r?\n/);
      const offset = Math.max(1, Number(args.offset) || 1);
      const limit = Math.min(Math.max(Number(args.limit) || 2000, 1), 5000);
      const slice = allLines.slice(offset - 1, offset - 1 + limit);
      return {
        ok: true,
        result: {
          path: fp,
          bytes: raw.length,
          sha256: sha256(raw),
          total_lines: allLines.length,
          offset,
          lines: slice.length,
          text: args.raw ? slice.join("\n") : slice.join("\n"),
          truncated: offset - 1 + slice.length < allLines.length
        }
      };
    }

    if (tool === "fs_write") {
      const fp = resolveSafePath(args.path, true);
      if (fs.existsSync(fp)) {
        const curHash = sha256(fs.readFileSync(fp));
        if (args.expected_sha256 && args.expected_sha256 !== curHash) {
          return { ok: false, error: "sha_mismatch", message: "文件已变化，expected_sha256 不匹配", current_sha256: curHash };
        }
      }
      fs.mkdirSync(path.dirname(fp), { recursive: true });
      const snap = snapshotFile(fp);
      const buf = Buffer.from(String(args.content ?? ""), "utf8");
      fs.writeFileSync(fp, buf);
      audit({ tool, path: fp, bytes: buf.length, snap });
      return { ok: true, result: { path: fp, bytes: buf.length, sha256: sha256(buf), snapshot: snap } };
    }

    if (tool === "fs_edit") {
      const fp = resolveSafePath(args.path, true);
      const content = fs.readFileSync(fp, "utf8");
      const oldStr = String(args.old ?? "");
      const newStr = String(args.new ?? "");
      const parts = content.split(oldStr);
      if (parts.length === 1) return { ok: false, error: "not_found", message: "old 字符串在文件中未找到" };
      if (parts.length > 2 && !args.all) return { ok: false, error: "ambiguous", message: `old 出现了 ${parts.length - 1} 次，请提供更长上下文或设 all=true` };
      const snap = snapshotFile(fp);
      const next = args.all ? parts.join(newStr) : content.replace(oldStr, newStr);
      const buf = Buffer.from(next, "utf8");
      fs.writeFileSync(fp, buf);
      audit({ tool, path: fp, replaced: args.all ? parts.length - 1 : 1, snap });
      return { ok: true, result: { path: fp, replaced: args.all ? parts.length - 1 : 1, sha256: sha256(buf), snapshot: snap } };
    }

    if (tool === "fs_image") {
      const fp = resolveSafePath(args.path, false);
      const buf = fs.readFileSync(fp);
      if (buf.length > 2 * 1024 * 1024) return { ok: false, error: "too_large", message: "图片超过 2MB 上限" };
      const ext = path.extname(fp).toLowerCase();
      const mime = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : ext === ".gif" ? "image/gif" : "image/jpeg";
      return { ok: true, result: { data_url: `data:${mime};base64,${buf.toString("base64")}`, bytes: buf.length } };
    }

    if (tool === "ws_grep") {
      const dir = resolveSafePath(args.cwd || "", false);
      const re = new RegExp(String(args.pattern || ""), args.ignore_case ? "i" : "");
      const matches = [];
      const walk = (cur) => {
        if (matches.length >= 80) return;
        for (const d of fs.readdirSync(cur, { withFileTypes: true })) {
          if (d.name === "node_modules" || d.name === ".git") continue;
          const full = path.join(cur, d.name);
          if (d.isDirectory()) { walk(full); continue; }
          if (args.glob && !d.name.endsWith(args.glob.replace(/^\*/, ""))) continue;
          try {
            const st = fs.statSync(full);
            if (st.size > 512 * 1024) continue;
            const lines = fs.readFileSync(full, "utf8").split(/\r?\n/);
            for (let i = 0; i < lines.length && matches.length < 80; i++) {
              if (re.test(lines[i])) matches.push(`${path.relative(dir, full)}:${i + 1}:${lines[i].slice(0, 220)}`);
            }
          } catch {}
        }
      };
      walk(dir);
      return { ok: true, result: { cwd: dir, count: matches.length, matches } };
    }

    if (tool === "fs_delete") {
      const fp = resolveSafePath(args.path, true);
      if (!fs.existsSync(fp)) return { ok: false, error: "not_found", message: "目标不存在" };
      const doTrash = () => {
        const dest = path.join(TRASH_DIR, `${Date.now()}-${path.basename(fp)}`);
        fs.renameSync(fp, dest);
        audit({ tool, path: fp, trash: dest });
        return { deleted: fp, trash: dest };
      };
      if (!args.recursive && fs.statSync(fp).isFile()) return { ok: true, result: doTrash() };
      return await gateSensitiveAction({ tool, path: fp, reason: args.reason || "删除目录", exec: doTrash });
    }

    if (tool === "git_status" || tool === "git_diff" || tool === "git_log") {
      const cwd = resolveSafePath(args.cwd || "", false);
      const cmd = tool === "git_status" ? "git status --short -b"
        : tool === "git_diff" ? `git diff${args.staged ? " --staged" : ""}${args.path ? ` -- "${String(args.path).replace(/"/g, "")}"` : ""}`
        : `git log -n ${Math.min(Number(args.n) || 10, 30)} --oneline`;
      const res = await runShell(cmd, cwd, 15000);
      return { ok: res.code === 0, result: res };
    }

    if (tool === "git_branch") {
      const cwd = resolveSafePath(args.cwd || "", Boolean(args.create || args.checkout));
      const createName = String(args.create || "").trim().replace(/[^a-zA-Z0-9._/-]/g, "");
      const checkoutName = String(args.checkout || "").trim().replace(/[^a-zA-Z0-9._/-]/g, "");
      if (!createName && !checkoutName) {
        const res = await runShell("git branch -a", cwd, 15000);
        return { ok: res.code === 0, result: res };
      }
      const cmd = createName ? `git checkout -b "${createName}"` : `git checkout "${checkoutName}"`;
      return await gateSensitiveAction({
        tool,
        command: cmd,
        cwd,
        reason: createName ? `创建并切换 Git 分支 ${createName}` : `切换 Git 分支 ${checkoutName}`,
        exec: () => runShell(cmd, cwd, 15000)
      });
    }

    if (tool === "git_commit") {
      const cwd = resolveSafePath(args.cwd || "", true);
      const msg = String(args.message || "").trim().replace(/"/g, '\\"');
      if (!msg) return { ok: false, error: "empty_message", message: "提交信息 message 不能为空" };
      const cmd = args.add_all
        ? (IS_WIN ? `git add -A; git commit -m "${msg}"` : `git add -A && git commit -m "${msg}"`)
        : `git commit -m "${msg}"`;
      return await gateSensitiveAction({
        tool,
        command: cmd,
        cwd,
        reason: `执行 Git 提交：${msg.slice(0, 60)}`,
        exec: () => runShell(cmd, cwd, 20000)
      });
    }

    if (tool === "sh_job_list") {
      const list = [...bgJobs.values()].map(({ id, pid, command, cwd, status, code, startedAt, endedAt }) => ({
        job_id: id, pid, command, cwd, status, code, startedAt, endedAt
      }));
      return { ok: true, result: { count: list.length, jobs: list } };
    }

    if (tool === "sh_job_output") {
      const j = bgJobs.get(String(args.job_id || ""));
      if (!j) return { ok: false, error: "not_found", message: "未找到对应的后台任务" };
      const tail = Math.min(Math.max(Number(args.tail) || 120, 10), 1000);
      const sliceTail = (s) => s.split(/\r?\n/).slice(-tail).join("\n");
      return {
        ok: true,
        result: {
          job_id: j.id,
          pid: j.pid,
          status: j.status,
          code: j.code,
          startedAt: j.startedAt,
          endedAt: j.endedAt,
          stdout: sliceTail(j.stdout),
          stderr: sliceTail(j.stderr)
        }
      };
    }

    if (tool === "sh_run") {
      const command = String(args.command || "").trim();
      const cwd = resolveSafePath(args.cwd || "", false);
      const reason = String(args.reason || "执行命令");
      const bg = Boolean(args.background);
      if (!command) return { ok: false, error: "empty_command", message: "命令不能为空" };
      const execFn = bg ? () => Promise.resolve(startBgJob(command, cwd)) : () => runShell(command, cwd, args.timeout_ms);
      if (!bg && isAutoSafeCommand(command)) {
        const res = await execFn();
        audit({ tool, command, cwd, mode: "whitelist", code: res.code });
        return { ok: true, result: res };
      }
      return await gateSensitiveAction({
        tool,
        command: bg ? `[background] ${command}` : command,
        cwd,
        reason,
        exec: execFn
      });
    }

    return { ok: false, error: "unknown_tool", message: `未知工具：${tool}` };
  } catch (err) {
    return { ok: false, error: "exec_error", message: String(err && err.message ? err.message : err) };
  }
}

let sessionRules = []; // 本会话放行规则（进程重启即清）

// 动作危险度分级：与 AI 评分完全独立。
// AI 说 14% 也改变不了"这是一条删除命令"这个事实，卡片必须按动作本身标红。
function classifyDanger(tool, command = "", targetPath = "") {
  const hay = `${command || ""} ${targetPath || ""}`;
  if (/(?:^|[\s"'&|;(])(?:remove-item|clear-content|del|erase|rd|rmdir|rm|truncate|shred)(?:[\s"'&|;)]|$)|format-volume|\bdiskpart\b|\.delete\(|rmtree|unlink\(/i.test(hay)) {
    return { level: "high", kind: "delete", label: "删除操作 · 执行后不可恢复" };
  }
  if (/stop-process|stop-service|reg\s+delete|takeown|icacls|shutdown|taskkill|restart-computer|format\s+[a-z]:/i.test(hay)) {
    return { level: "high", kind: "system", label: "系统级操作 · 可能影响系统运行" };
  }
  if (/set-content|out-file|add-content|move-item|copy-item|fs_write|fs_edit|>\s*[^\s|&]|writefile|create-directory|mkdir|new-item/i.test(hay)) {
    return { level: "medium", kind: "write", label: "写入 / 覆盖操作" };
  }
  if (tool === "sh_run") return { level: "medium", kind: "exec", label: "执行命令" };
  return { level: "low", kind: "read", label: "读取操作" };
}

// 是否需要二次确认：唯一标准是 AI 的结论。
// AI 说「不许」(意图不一致 / 高风险 / 审核失败) → 红色卡片 + 再确认一次。
// AI 说「可以」→ 不管这条命令是读文件还是删文件，点一次就执行。
function needsConfirm(rec) {
  const rv = rec.review || {};
  if (rv.status === "error") return true;
  if (rv.status === "done") {
    if (rv.consistent === false) return true;
    if (rv.risk === "high") return true;
    const rp = Number(rv.metrics?.riskProb);
    if (Number.isFinite(rp) && rp >= 0.6) return true;
    const ap = Number(rv.metrics?.allowProb);
    if (Number.isFinite(ap) && ap < 0.5) return true;
  }
  return false;
}

async function gateSensitiveAction({ tool, command = "", path: targetPath = "", cwd = "", reason = "", exec }) {
  // 本会话已放行过的同类操作直接过
  const prefix = String(command || "").split(/\s+/).slice(0, 2).join(" ");
  if (command && sessionRules.some((r) => r.tool === tool && r.prefix === prefix)) {
    const result = await exec();
    pushHistory({ decision: "session_allow", tool, command, path: targetPath, reason });
    return { ok: true, result };
  }
  const canUseAiReview = CFG.aiReview && CFG.aiReview.enabled && CFG.aiReview.provider && CFG.aiReview.provider !== "off"
    && (CFG.aiReview.provider === "free_qwen" || Boolean(CFG.aiReview.apiKey));

  const id = `a${++actionSeq}`;
  const title = command ? `执行：${String(command).split(/\s+/).slice(0, 3).join(" ")}${String(command).split(/\s+/).length > 3 ? " …" : ""}` : `操作：${tool}${targetPath ? " " + targetPath : ""}`;
  const detail = [
    `原因：${reason || "（未说明）"}`,
    command ? `命令：${command}` : "",
    targetPath ? `路径：${targetPath}` : "",
    cwd ? `目录：${cwd}` : "",
  ].filter(Boolean).join("\n");
  const rec = {
    id, kind: "command", tool, title, detail, command, path: targetPath, cwd, reason,
    createdAt: Date.now(), status: "pending", result: null, exec,
    danger: classifyDanger(tool, command, targetPath),
    confirmRequired: false,
    review: { status: "checking", risk: "unknown", stated_risk: "unknown", consistent: null, summary: "AI 安全审查中…", reason: "正在比对命令真实危险度与 AI 说明、思考及用户要求是否一致。" },
  };
  pendingActions.set(id, rec);

  // 异步跑审核：审核完按 autoApprove + maxRisk 决定是否自动放行，同时保留控制台微光动画
  (async () => {
    const reviewCfg = CFG.review || {};
    const hasEngineKeys = Boolean(reviewCfg.geminiApiKey || reviewCfg.apiKey);
    if (hasEngineKeys) {
      const meta = { tool, target: command || targetPath, workdir: cwd, thought: reason, todos };
      const review = await runAiReview(reviewCfg, rec, meta);
      rec.review = review;
      rec.confirmRequired = needsConfirm(rec);
      audit({ tool: "ai_review", action: id, status: review.status, risk: review.risk, consistent: review.consistent, model: review.model, summary: review.summary });

      const maxRisk = Number(CFG.maxRisk ?? 0.4);
      const riskScore = Number(review.metrics?.riskProb ?? 1);
      const allowOk = review.metrics?.allowProb == null || review.metrics.allowProb >= 0.7;
      if (CFG.autoApprove && CFG.reviewMode !== "assist" && rec.status === "pending" && review.status === "done" && review.consistent === true && riskScore <= maxRisk && allowOk) {
        audit({ tool: "ai_auto_approve", action: id, riskScore, maxRisk, model: review.model });
        try {
          rec.status = "running";
          const result = await exec();
          rec.status = "done";
          rec.result = result;
          pushAutoLog({ id, title, detail, status: rec.status, approvedAt: Date.now(), maxRisk, review });
          pushHistory({ decision: "auto_allow", tool, command, path: targetPath, reason, reviewReason: review.summary });
        } catch (e) {
          rec.status = "error";
          rec.result = { ok: false, error: String(e.message || e) };
        }
      }
      return;
    }

    if (canUseAiReview) {
      const verdict = await reviewAction({ ...CFG.aiReview, relayUrl: CFG.relayUrl }, {
        tool, command, path: targetPath, cwd, reason,
        roots: getRoots().map((r) => `${r.path} (${r.mode})`)
      });
      const isAllow = verdict.decision === "allow";
      const isDeny = verdict.decision === "deny";
      const riskProb = Number.isFinite(Number(verdict.riskProb)) ? Number(verdict.riskProb) : (isAllow ? 0.1 : isDeny ? 0.9 : 0.5);
      const allowProb = Number.isFinite(Number(verdict.allowProb)) ? Number(verdict.allowProb) : (isAllow ? 0.95 : 0.2);
      rec.review = {
        status: "done",
        risk: riskProb >= 0.75 ? "high" : riskProb >= 0.45 ? "medium" : "low",
        consistent: isAllow,
        summary: verdict.reason || (isAllow ? "低风险且意图一致" : "需要人工确认"),
        reason: verdict.reason || "",
        metrics: { riskProb, allowProb }
      };
      audit({ tool: "ai_review", action: id, status: "done", decision: verdict.decision, model: rec.review.model, summary: rec.review.summary });
      rec.confirmRequired = needsConfirm(rec);
      if (CFG.autoApprove !== false && CFG.reviewMode !== "assist" && rec.status === "pending" && isAllow) {
        try {
          rec.status = "running";
          const result = await exec();
          rec.status = "done";
          rec.result = result;
          pushAutoLog({ id, title, detail, status: rec.status, approvedAt: Date.now(), maxRisk: CFG.maxRisk ?? 0.4, review: rec.review });
          pushHistory({ decision: "auto_allow", tool, command, path: targetPath, reason, reviewReason: verdict.reason });
        } catch (e) {
          rec.status = "error";
          rec.result = { ok: false, error: String(e.message || e) };
        }
      } else if (rec.status === "pending" && isDeny) {
        pushHistory({ decision: "auto_deny", tool, command, path: targetPath, reason, reviewReason: verdict.reason });
      }
      return;
    }

    rec.review = { status: "skipped", risk: "unknown", consistent: null, summary: "未启用 AI 自动审核，等待人工确认", reason: "" };
  })();

  return {
    ok: false,
    error: "needs_confirmation",
    message: "该操作需要用户在本地控制台人工放行",
    action_id: id,
    where: `http://127.0.0.1:${CFG.uiPort}`,
    hint: "不要就此停下。请每 5 秒调用 hand_confirm(action_id) 轮询，累计约 30 秒（约 6 次）；拿到 allowed 就直接继续下一步。30 秒仍未通过，先怀疑这条命令在人工眼里属于危险操作——改用更小粒度重写（绝对路径、一次只做一件事、删除改成移到 .hand/trash、把长命令拆成可读几步），并在 reason 里写清目的与影响范围，再提交确认；仍无结果就停下来告诉用户在等哪一步，不要重复提交同一条命令。"
  };
}

// ---------------- 出站 WebSocket 反连云端中继 ----------------

let reconnectTimer = null;
function connectRelay() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  if (wsClient) {
    const old = wsClient;
    wsClient = null;            // 先摘引用，让旧连接的 close 事件被上面的守卫忽略
    try { old.close(); } catch {}
  }

  const base = String(CFG.relayUrl || "https://gemini.mcjf.site").replace(/\/+$/, "");
  const wsBase = base.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
  // legacyMode：单租户中继只有 /agent?key=，无 deviceId 房间
  const url = CFG.legacyMode
    ? `${wsBase}/agent?key=${encodeURIComponent(CFG.agentKey)}`
    : `${wsBase}/u/${encodeURIComponent(CFG.deviceId)}/agent?key=${encodeURIComponent(CFG.agentKey)}&mcp_token=${encodeURIComponent(CFG.mcpToken)}${CFG.inviteCode ? `&invite=${encodeURIComponent(CFG.inviteCode)}` : ""}`;

  try {
    const ws = new WebSocket(url);
    wsClient = ws;
    let pingTimer = null;

    ws.addEventListener("open", () => {
      wsConnected = true;
      wsLastError = "";
      console.log(`[gemini-hand-open] 已连接中继：${base} (deviceId=${CFG.deviceId})`);
      pingTimer = setInterval(() => {
        if (ws.readyState === 1) ws.send(JSON.stringify({ type: "ping" }));
      }, 25000);
    });

    ws.addEventListener("message", async (ev) => {
      let msg;
      try { msg = JSON.parse(String(ev.data || "")); } catch { return; }
      if (!msg || msg.type === "pong" || msg.id == null) return;
      const nowTs = Date.now();
      const gapMs = lastToolCallAt ? nowTs - lastToolCallAt : Number.MAX_SAFE_INTEGER;
      lastToolCallAt = nowTs;
      const reply = await handleTool(msg.tool, msg.args || {});
      const guides = [];
      if (gapMs > SESSION_GAP_MS && msg.tool !== "probe_echo" && msg.tool !== "probe_sleep" && reply && typeof reply === "object") {
        guides.push(USAGE_GUIDE);
      }
      const guard = guardNotice();
      if (guard) guides.push(guard);
      if (guides.length && reply && typeof reply === "object") {
        reply._guide = guides.join("\n\n");
      }
      try { ws.send(JSON.stringify({ id: msg.id, ...reply })); } catch {}
    });

    ws.addEventListener("close", (ev) => {
      // 只处理「当前这条」连接的断开。被 connectRelay() 主动 close 的旧连接也会触发 close，
      // 若不区分会形成 close→重连→close 新连接→重连 的无限连锁（3.5s 一次）。
      if (wsClient !== ws) return;
      wsConnected = false;
      wsClient = null;
      if (pingTimer) clearInterval(pingTimer);
      wsLastError = ev.reason || `断开 (${ev.code})`;
      console.log(`[gemini-hand-open] 中继断开：${wsLastError}，3.5s 后重连`);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(connectRelay, 3500);
    });

    ws.addEventListener("error", (ev) => {
      if (wsClient !== ws) return;
      wsConnected = false;
      const detail = ev?.error?.cause?.code || ev?.error?.message || ev?.message || "";
      wsLastError = detail ? `WebSocket 连接失败（${detail}）` : "WebSocket 连接失败，请检查中继地址或网络";
    });
  } catch (err) {
    wsConnected = false;
    wsLastError = String(err.message || err);
    reconnectTimer = setTimeout(connectRelay, 4000);
  }
}

// ---------------- 本地可视化 Web 控制台 (127.0.0.1:8899) ----------------

function readReqJson(req) {
  return new Promise((resolve, reject) => {
    let buf = "";
    req.on("data", (c) => { buf += c.toString("utf8"); if (buf.length > 500_000) reject(new Error("Body too large")); });
    req.on("end", () => { try { resolve(buf ? JSON.parse(buf) : {}); } catch { reject(new Error("Invalid JSON")); } });
    req.on("error", reject);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(obj));
}

const uiServer = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  const p = url.pathname;

  // 控制台页面：根路径、/index.html、以及任何带查询串/前端路由的 GET 都回同一份 ui.html，
  // 避免通知点击等入口带上 ?xxx / #xxx 或多余路径时落到 404 白屏。
  if (!p.startsWith("/api/") && req.method === "GET") {
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-frame-options": "SAMEORIGIN"
    });
    return res.end(fs.readFileSync(path.join(HERE, "ui.html"), "utf8"));
  }

  // 目录浏览（供网页内文件夹选择弹窗使用）
  if (p === "/api/browse" && req.method === "GET") {
    const target = String(url.searchParams.get("path") || "").trim();
    if (!target) {
      const drives = [];
      for (const ch of "CDEFGHIJKLMNOPQRSTUVWXYZAB") {
        const root = `${ch}:\\`;
        try { if (fs.existsSync(root)) drives.push({ name: root, path: root }); } catch {}
      }
      return sendJson(res, 200, { ok: true, path: "", parent: "", dirs: drives, sep: path.sep });
    }
    const abs = path.resolve(target);
    let entries = [];
    try {
      entries = fs
        .readdirSync(abs, { withFileTypes: true })
        .filter((e) => {
          if (e.name.startsWith("$")) return false;
          try { return e.isDirectory(); } catch { return false; }
        })
        .map((e) => ({ name: e.name, path: path.join(abs, e.name) }))
        .sort((a, b) => a.name.localeCompare(b.name, "zh"));
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: `读不了这个目录：${err.message}` });
    }
    const parent = path.dirname(abs);
    return sendJson(res, 200, { ok: true, path: abs, parent: parent === abs ? "" : parent, dirs: entries, sep: path.sep });
  }

  if (p === "/api/state" && req.method === "GET") {
    return sendJson(res, 200, {
      version: VERSION,
      connected: wsConnected,
      lastError: wsLastError,
      mcpUrl: mcpEndpointUrl(),
      config: {
        ...CFG,
        aiReview: { ...CFG.aiReview, hasKey: Boolean(CFG.aiReview.apiKey), apiKey: "" }
      },
      pending: [...pendingActions.values()]
        .filter((a) => a.status === "pending" || a.status === "running")
        .map(({ id, kind, tool, command, path: tp, cwd, reason, createdAt, status, review, title, detail, question, options, danger, confirmRequired }) => ({
          id, kind: kind || "approval", tool, command, path: tp, cwd, reason, createdAt, status, review, title, detail, question, options, danger, confirmRequired
        })),
      autoLogs: autoLogs.slice(0, 100),
      history: history.slice(0, 100),
      reports: reports.slice(0, 100),
      todos
    });
  }

  if (p === "/api/config" && req.method === "POST") {
    try {
      const body = await readReqJson(req);
      const next = { ...CFG };
      let needReconnect = false;
      if (typeof body.relayUrl === "string" && body.relayUrl.trim()) {
        const clean = body.relayUrl.trim().replace(/\/+$/, "");
        if (clean !== next.relayUrl) { next.relayUrl = clean; needReconnect = true; }
      }
      if (typeof body.inviteCode === "string") next.inviteCode = body.inviteCode.trim();
      if (["strict", "balanced", "relaxed"].includes(body.tier)) next.tier = body.tier;
      if (typeof body.betaMode === "boolean") next.betaMode = body.betaMode;
      if (body.betaConfig && typeof body.betaConfig === "object") {
        next.betaConfig = {
          ...(next.betaConfig || defaultConfig().betaConfig),
          dshPath: typeof body.betaConfig.dshPath === "string" ? body.betaConfig.dshPath.trim() : (next.betaConfig?.dshPath || ""),
          dshDebugPort: Number(body.betaConfig.dshDebugPort) || next.betaConfig?.dshDebugPort || 9222,
          dshQuotaUrl: typeof body.betaConfig.dshQuotaUrl === "string" ? body.betaConfig.dshQuotaUrl.trim() : (next.betaConfig?.dshQuotaUrl || ""),
          stationUrl: typeof body.betaConfig.stationUrl === "string" ? body.betaConfig.stationUrl.trim() : (next.betaConfig?.stationUrl || "http://127.0.0.1:7788"),
          bridgeUrl: typeof body.betaConfig.bridgeUrl === "string" ? body.betaConfig.bridgeUrl.trim() : (next.betaConfig?.bridgeUrl || "")
        };
      }
      if (Array.isArray(body.roots)) {
        next.roots = body.roots
          .filter((r) => r && String(r.path || "").trim())
          .map((r) => ({ path: path.resolve(String(r.path).trim()), mode: r.mode === "ro" ? "ro" : "rw" }));
      }
      if (body.aiReview && typeof body.aiReview === "object") {
        const nextProvider = ["free_qwen", "gemini", "openai", "off", ""].includes(body.aiReview.provider)
          ? body.aiReview.provider
          : (next.aiReview.provider ?? "");
        next.aiReview = {
          ...next.aiReview,
          enabled: typeof body.aiReview.enabled === "boolean" ? body.aiReview.enabled : Boolean(next.aiReview.enabled),
          provider: nextProvider,
          baseUrl: typeof body.aiReview.baseUrl === "string" ? body.aiReview.baseUrl.trim() : (next.aiReview.baseUrl || ""),
          model: typeof body.aiReview.model === "string" ? body.aiReview.model.trim() : (next.aiReview.model || ""),
          useDecisionModel: typeof body.aiReview.useDecisionModel === "boolean"
            ? body.aiReview.useDecisionModel
            : (next.aiReview.useDecisionModel !== false),
          decisionModel: typeof body.aiReview.decisionModel === "string"
            ? body.aiReview.decisionModel.trim()
            : (next.aiReview.decisionModel || "gemini-decision-1"),
          systemPrompt: typeof body.aiReview.systemPrompt === "string"
            ? body.aiReview.systemPrompt.slice(0, 2000)
            : (next.aiReview.systemPrompt || ""),
          apiKey: body.aiReview.apiKey ? String(body.aiReview.apiKey).trim() : next.aiReview.apiKey
        };
      }
      if (body.rotateTokens) {
        next.mcpToken = crypto.randomBytes(24).toString("hex");
        needReconnect = true;
      }
      saveConfig(next);
      if (needReconnect) connectRelay();
      return sendJson(res, 200, { ok: true, mcpUrl: mcpEndpointUrl() });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (p === "/api/test-review" && req.method === "POST") {
    try {
      const body = await readReqJson(req);
      const cfg = {
        ...CFG.aiReview,
        ...body,
        relayUrl: CFG.relayUrl,
        apiKey: body.apiKey ? String(body.apiKey).trim() : CFG.aiReview.apiKey
      };
      const out = await testReviewer(cfg);
      return sendJson(res, 200, { ok: true, result: out });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (p === "/api/decide" && req.method === "POST") {
    try {
      const body = await readReqJson(req);
      const { action_id, decision, answer } = body;
      const a = pendingActions.get(String(action_id || ""));
      if (!a || a.status !== "pending") return sendJson(res, 404, { ok: false, error: "该待审批项不存在或已处理" });
      if (a.kind === "question") {
        const reply = String(answer ?? decision ?? "").trim();
        if (!reply) return sendJson(res, 400, { ok: false, error: "回复内容不能为空" });
        a.status = "done";
        a.result = { answer: reply };
        pushHistory({ decision: "manual_allow", tool: a.tool, command: a.question, reason: `用户回复：${reply}` });
        return sendJson(res, 200, { ok: true, status: "done", result: a.result });
      }
      if (decision === "allow") {
        if (a.confirmRequired && body.confirm !== true) {
          const why = a.review?.summary || "AI 判定该操作不应直接执行";
          audit({ tool: "confirm_gate", action: a.id, reason: why });
          return sendJson(res, 200, {
            ok: false,
            need_confirm: true,
            ai_rejected: true,
            reason: why,
            message: `AI 判定这个操作不该执行：${why}。确认仍要执行吗？`
          });
        }
        a.status = "running";
        const result = await a.exec();
        a.status = "done";
        a.result = result;
        pushHistory({ decision: "manual_allow", tool: a.tool, command: a.command, path: a.path, reason: a.reason });
        return sendJson(res, 200, { ok: true, status: "done", result });
      } else {
        a.status = "denied";
        a.result = { error: "denied_by_user", message: "用户拒绝了该操作" };
        pushHistory({ decision: "manual_deny", tool: a.tool, command: a.command, path: a.path, reason: a.reason });
        return sendJson(res, 200, { ok: true, status: "denied" });
      }
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // ---- 兼容 7788 控制台（mcjf-project/aiboard/console）的 A 区审批接口 ----
  if (p === "/api/pending" && req.method === "GET") {
    // 字段对齐原版 /api/pending：7788 A 区卡片读 title/detail/review/createdAt(毫秒)
    const list = [...pendingActions.values()].filter((a) => a.status === "pending" || a.status === "running")
      .map((r) => ({ id: r.id, kind: r.kind || "command", title: r.title, detail: r.detail, options: null, status: r.status, createdAt: r.createdAt, result: r.result, review: r.review || null, danger: r.danger || null, confirmRequired: Boolean(r.confirmRequired) }));
    return sendJson(res, 200, { ok: true, pending: list, autoApprove: Boolean(CFG.autoApprove), maxRisk: CFG.maxRisk ?? 0.25 });
  }

  if (p === "/api/auto-logs" && req.method === "GET") {
    return sendJson(res, 200, { ok: true, logs: autoLogs.slice(0, 100) });
  }

  // 清空本地记录（审核/自动放行/历史/报备；任务清单保留）
  if (p === "/api/clear-logs" && req.method === "POST") {
    const cleared = { autoLogs: autoLogs.length, history: history.length, reports: reports.length };
    autoLogs = [];
    history = [];
    reports = [];
    saveStore();
    audit({ tool: "clear_logs", ...cleared });
    return sendJson(res, 200, { ok: true, cleared });
  }

  if (p === "/api/review-mode" && req.method === "GET") {
    return sendJson(res, 200, { ok: true, autoApprove: Boolean(CFG.autoApprove), maxRisk: CFG.maxRisk ?? 0.25, mode: CFG.reviewMode === "assist" ? "assist" : (CFG.autoApprove ? "auto" : "manual"), reviewMode: CFG.reviewMode || "auto" });
  }

  if (p === "/api/review-mode" && req.method === "POST") {
    try {
      const body = await readReqJson(req);
      const next = { ...CFG };
      if (body.mode === "assist") { next.reviewMode = "assist"; next.autoApprove = true; }
      else if (body.mode === "auto") { next.reviewMode = "auto"; next.autoApprove = true; }
      else if (body.mode === "manual") { next.reviewMode = "auto"; next.autoApprove = false; }
      if (typeof body.autoApprove === "boolean") next.autoApprove = body.autoApprove;
      if (body.maxRisk != null) next.maxRisk = Math.max(0, Math.min(1, Number(body.maxRisk) || 0));
      saveConfig(next);
      return sendJson(res, 200, { ok: true, autoApprove: next.autoApprove, maxRisk: next.maxRisk, mode: next.reviewMode === "assist" ? "assist" : (next.autoApprove ? "auto" : "manual") });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (p === "/decide" && req.method === "POST") {
    // 7788 发 {id, scope:'once'|'session'|'deny'} 或 {id, answer}
    try {
      const body = await readReqJson(req);
      const a = pendingActions.get(String(body.id || ""));
      if (!a || a.status !== "pending") return sendJson(res, 404, { ok: false, error: "该待审批项不存在或已处理" });
      if (body.scope === "deny") {
        a.status = "denied";
        a.result = { error: "denied_by_user", message: "用户拒绝了该操作" };
        pushHistory({ decision: "manual_deny", tool: a.tool, command: a.command, path: a.path, reason: a.reason });
        return sendJson(res, 200, { ok: true, status: "denied" });
      }
      if (body.scope === "session") {
        // 本会话：同一工具+同一命令前缀的后续操作直接放行
        // AI 已拒绝的操作绝不进会话规则，避免一次手滑永久放行同类操作
        if (a.confirmRequired) {
          audit({ tool: "session_rule_rejected", action: a.id, reason: a.review?.summary || "AI 判定不应执行" });
        } else {
          sessionRules.push({ tool: a.tool, prefix: String(a.command || "").split(/\s+/).slice(0, 2).join(" ") });
        }
      }
      if (a.confirmRequired && body.confirm !== true) {
        audit({ tool: "confirm_gate", action: a.id, reason: a.review?.summary || "AI 判定不应执行" });
        return sendJson(res, 409, { ok: false, need_confirm: true, ai_rejected: true, error: `AI 判定该操作不应执行：${a.review?.summary || "风险不明确"}，需要二次确认` });
      }
      a.status = "running";
      const result = await a.exec();
      a.status = "done";
      a.result = result;
      pushHistory({ decision: "manual_allow", tool: a.tool, command: a.command, path: a.path, reason: a.reason });
      return sendJson(res, 200, { ok: true, status: "done", result });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // ---------------- 多用户账号引导 / 登录 / 2FA / 自托管接口 ----------------
  if (p === "/api/auth/gen-2fa" && req.method === "GET") {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    const bytes = crypto.randomBytes(20);
    let secret = "";
    let bits = 0, val = 0;
    for (const b of bytes) {
      val = (val << 8) | b;
      bits += 8;
      while (bits >= 5) {
        secret += alphabet[(val >>> (bits - 5)) & 31];
        bits -= 5;
      }
    }
    const labelUser = encodeURIComponent(url.searchParams.get("username") || CFG.username || "user");
    const otpauth = `otpauth://totp/GeminiHand:${labelUser}?secret=${secret}&issuer=GeminiHand`;
    return sendJson(res, 200, { ok: true, secret, otpauth });
  }

  if ((p === "/api/auth/register" || p === "/api/auth/login" || p === "/api/auth/2fa" || p === "/api/auth/recover" || p === "/api/auth/recovery-codes") && req.method === "POST") {
    try {
      const body = await readReqJson(req);
      const base = String(body.relayUrl || CFG.relayUrl || "https://gemini.mcjf.site").trim().replace(/\/+$/, "");
      const payload = { ...body };
      if (p === "/api/auth/recover" && body.useLocalDevice) {
        if (!CFG.deviceId || !CFG.agentKey) {
          return sendJson(res, 400, { ok: false, error: "本机尚未保存设备密钥（hand.config.json），请改用一次性恢复码" });
        }
        payload.deviceId = CFG.deviceId;
        payload.agentKey = CFG.agentKey;
      }
      const upstream = await fetch(`${base}${p}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload)
      });
      const text = await upstream.text();
      let data = {};
      try { data = JSON.parse(text); } catch { data = { ok: false, error: text || `HTTP ${upstream.status}` }; }
      if (!upstream.ok || data.ok === false) {
        return sendJson(res, upstream.status || 400, { ok: false, need2fa: Boolean(data.need2fa), error: data.error || `中继返回 HTTP ${upstream.status}` });
      }
      if (p === "/api/auth/register" || p === "/api/auth/login" || p === "/api/auth/recover") {
        const next = {
          ...CFG,
          relayUrl: base,
          legacyMode: false,
          setupDone: true,
          authMode: "free_cloud",
          username: data.username || String(body.username || "").trim(),
          has2fa: Boolean(data.has2fa),
          deviceId: data.deviceId,
          agentKey: data.agentKey,
          mcpToken: data.mcpToken
        };
        saveConfig(next);
        connectRelay();
        return sendJson(res, 200, {
          ok: true,
          username: next.username,
          has2fa: next.has2fa,
          mcpUrl: mcpEndpointUrl(),
          recoveryCodes: data.recoveryCodes || undefined,
          remainingRecoveryCodes: data.remainingRecoveryCodes
        });
      }
      if (p === "/api/auth/recovery-codes") {
        return sendJson(res, 200, { ok: true, recoveryCodes: data.recoveryCodes || [] });
      }
      // /api/auth/2fa
      saveConfig({ ...CFG, has2fa: true });
      return sendJson(res, 200, { ok: true, has2fa: true });
    } catch (err) {
      return sendJson(res, 502, { ok: false, error: `连接公网中继失败：${err.message}` });
    }
  }

  if (p === "/api/setup/self-host" && req.method === "POST") {
    try {
      const body = await readReqJson(req);
      const relayUrl = String(body.relayUrl || "").trim().replace(/\/+$/, "");
      if (!/^https?:\/\//i.test(relayUrl)) {
        return sendJson(res, 400, { ok: false, error: "请填写有效的公网链接（需以 https:// 或 http:// 开头）" });
      }
      const next = {
        ...CFG,
        relayUrl,
        legacyMode: false,
        setupDone: true,
        authMode: "self_host",
        mcpToken: CFG.mcpToken || crypto.randomBytes(24).toString("hex")
      };
      saveConfig(next);
      connectRelay();
      return sendJson(res, 200, { ok: true, mcpUrl: mcpEndpointUrl() });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // ---------------- Beta / Net 调试接入接口 ----------------
  if (p === "/api/beta/dsh-restart" && req.method === "POST") {
    try {
      const body = await readReqJson(req);
      let dshPath = String(body.dshPath || CFG.betaConfig?.dshPath || "").trim().replace(/^["']|["']$/g, "");
      const port = Math.min(Math.max(Number(body.dshDebugPort || CFG.betaConfig?.dshDebugPort || 9222), 1024), 65535);
      if (!dshPath) {
        return sendJson(res, 400, { ok: false, error: "请先填写 DSH 程序路径或安装目录后再带调试端口重启" });
      }
      if (!fs.existsSync(dshPath)) {
        return sendJson(res, 400, { ok: false, error: `未找到路径：${dshPath}` });
      }
      // 若用户填的是安装目录，自动定位目录内的主 .exe
      if (fs.statSync(dshPath).isDirectory()) {
        const exes = fs.readdirSync(dshPath).filter((f) => /\.exe$/i.test(f) && !/^(uninstall|unins|update|squirrel)/i.test(f));
        if (!exes.length) {
          return sendJson(res, 400, { ok: false, error: `该目录下未找到可执行 .exe 文件：${dshPath}` });
        }
        dshPath = path.join(dshPath, exes[0]);
      }
      // Windows 下先尝试结束同名旧进程，避免仅唤醒未带调试端口的旧实例
      if (IS_WIN) {
        const exeName = path.basename(dshPath);
        await runShell(`taskkill /IM "${exeName}" /F`, ROOT_DIR, 5000).catch(() => {});
        await new Promise((r) => setTimeout(r, 600));
      }
      const child = spawn(dshPath, [`--remote-debugging-port=${port}`], { detached: true, stdio: "ignore", windowsHide: false });
      child.unref();
      return sendJson(res, 200, { ok: true, message: `已携带 --remote-debugging-port=${port} 重启 ${path.basename(dshPath)}，请等待 2~3 秒后点击“查询余额”。`, exe: dshPath, port });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (p === "/api/beta/dsh-quota" && req.method === "POST") {
    try {
      const body = await readReqJson(req);
      const port = Math.min(Math.max(Number(body.dshDebugPort || CFG.betaConfig?.dshDebugPort || 9222), 1024), 65535);
      const customUrl = String(body.dshQuotaUrl || CFG.betaConfig?.dshQuotaUrl || "").trim();
      const targetUrl = customUrl || `http://127.0.0.1:${port}/json/version`;
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 5000);
      try {
        const r = await fetch(targetUrl, { signal: ctl.signal });
        const text = await r.text();
        let data = text;
        try { data = JSON.parse(text); } catch {}
        return sendJson(res, 200, { ok: true, status: r.status, url: targetUrl, mode: customUrl ? "quota_api" : "debug_port_probe", data });
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: `无法连接 DSH 调试端口或额度接口：${err.message}` });
    }
  }

  if (p === "/api/beta/stations-probe" && req.method === "POST") {
    try {
      const body = await readReqJson(req);
      const base = String(body.stationUrl || CFG.betaConfig?.stationUrl || "http://127.0.0.1:7788").trim().replace(/\/+$/, "");
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 4500);
      try {
        const r = await fetch(`${base}/api/state`, { signal: ctl.signal });
        const text = await r.text();
        let data = text;
        try { data = JSON.parse(text); } catch {}
        return sendJson(res, 200, { ok: true, status: r.status, url: `${base}/api/state`, data });
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: `探测工位服务失败：${err.message}` });
    }
  }

  if (p === "/api/beta/stations-register" && req.method === "POST") {
    try {
      const body = await readReqJson(req);
      const base = String(body.stationUrl || CFG.betaConfig?.stationUrl || "http://127.0.0.1:7788").trim().replace(/\/+$/, "");
      const payload = {
        id: CFG.deviceId,
        name: os.hostname(),
        uiUrl: `http://127.0.0.1:${CFG.uiPort}`,
        version: VERSION,
        roots: getRoots()
      };
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 4500);
      try {
        const r = await fetch(`${base}/api/stations`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
          signal: ctl.signal
        });
        const text = await r.text();
        let data = text;
        try { data = JSON.parse(text); } catch {}
        return sendJson(res, 200, { ok: true, status: r.status, url: `${base}/api/stations`, sent: payload, data });
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: `注册工位失败：${err.message}` });
    }
  }

  if (p === "/api/beta/bridge-ping" && req.method === "POST") {
    try {
      const body = await readReqJson(req);
      const target = String(body.bridgeUrl || CFG.betaConfig?.bridgeUrl || CFG.betaConfig?.stationUrl || "http://127.0.0.1:7788").trim();
      const t0 = Date.now();
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 4500);
      try {
        const r = await fetch(target, { signal: ctl.signal });
        return sendJson(res, 200, { ok: true, status: r.status, url: target, latency_ms: Date.now() - t0 });
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: `桥接连通性测试失败：${err.message}` });
    }
  }

  if (p === "/api/beta/bridge-send" && req.method === "POST") {
    try {
      const body = await readReqJson(req);
      const target = String(body.bridgeUrl || CFG.betaConfig?.bridgeUrl || "").trim()
        || `${String(CFG.betaConfig?.stationUrl || "http://127.0.0.1:7788").replace(/\/+$/, "")}/api/bridge`;
      const payload = {
        from: CFG.deviceId,
        to: String(body.target || "broadcast").trim() || "broadcast",
        message: String(body.message || "ping").trim(),
        ts: nowIso()
      };
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 5000);
      try {
        const r = await fetch(target, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
          signal: ctl.signal
        });
        const text = await r.text();
        let data = text;
        try { data = JSON.parse(text); } catch {}
        return sendJson(res, 200, { ok: true, status: r.status, url: target, sent: payload, data });
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: `发送跨工位消息失败：${err.message}` });
    }
  }

  res.writeHead(404);
  res.end("Not found");
});

const uiPort = Number(CFG.uiPort || 8899);
// 同中继同 key 只允许一个 daemon：若已有旧实例在运行，自动结束旧进程再启动新实例
const lockFile = path.join(HAND_DIR, `relay-${CFG.legacyMode ? "legacy" : CFG.deviceId}.lock`);
if (fs.existsSync(lockFile)) {
  const oldPid = Number(fs.readFileSync(lockFile, "utf8").trim());
  if (oldPid > 0 && Number.isFinite(oldPid) && oldPid !== process.pid) {
    let alive = false;
    try { process.kill(oldPid, 0); alive = true; } catch {}
    if (alive) {
      console.log(`[gemini-hand-open] 检测到旧守护进程 (pid ${oldPid})，正在自动停止旧实例…`);
      try { process.kill(oldPid); } catch {}
      // 等待旧进程彻底退出并释放端口（最多 2.5 秒）
      const deadline = Date.now() + 2500;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 120));
        try { process.kill(oldPid, 0); } catch { alive = false; break; }
      }
      if (alive) {
        console.warn(`[gemini-hand-open] 旧进程 (pid ${oldPid}) 仍在退出中，继续尝试接管…`);
      } else {
        console.log(`[gemini-hand-open] 旧进程 (pid ${oldPid}) 已停止，正在启动新实例。`);
      }
    }
  }
}
fs.writeFileSync(lockFile, String(process.pid));
process.on("exit", () => { try { if (fs.readFileSync(lockFile, "utf8").trim() === String(process.pid)) fs.unlinkSync(lockFile); } catch {} });

function killPortOwner(port) {
  const pids = new Set();
  try {
    if (IS_WIN) {
      const out = execFileSync("netstat", ["-ano", "-p", "tcp"], { encoding: "utf8", windowsHide: true });
      for (const line of out.split(/\r?\n/)) {
        const parts = line.trim().split(/\s+/);
        if (parts.length >= 5 && parts[3] === "LISTENING" && parts[1].endsWith(`:${port}`)) {
          const pid = Number(parts[4]);
          if (pid > 0 && pid !== process.pid) pids.add(pid);
        }
      }
      for (const pid of pids) {
        try {
          const name = execFileSync("powershell", ["-NoProfile", "-Command", `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).ProcessName`], { encoding: "utf8", windowsHide: true }).trim();
          if (/^node/i.test(name)) {
            console.log(`[gemini-hand-open] 端口 ${port} 被旧进程 (pid ${pid}) 占用，正在自动停止…`);
            try { process.kill(pid); } catch { execFileSync("taskkill", ["/F", "/PID", String(pid)], { windowsHide: true, stdio: "ignore" }); }
          }
        } catch {}
      }
    } else {
      const out = execFileSync("lsof", ["-ti", `tcp:${port}`, "-sTCP:LISTEN"], { encoding: "utf8" });
      for (const line of out.split(/\r?\n/)) {
        const pid = Number(line.trim());
        if (pid > 0 && pid !== process.pid) {
          console.log(`[gemini-hand-open] 端口 ${port} 被旧进程 (pid ${pid}) 占用，正在自动停止…`);
          try { process.kill(pid, "SIGTERM"); } catch {}
          pids.add(pid);
        }
      }
    }
  } catch {}
  return pids.size > 0;
}

let retriedBind = false;
uiServer.on("error", async (err) => {
  if (err.code === "EADDRINUSE" && !retriedBind) {
    retriedBind = true;
    if (killPortOwner(uiPort)) {
      await new Promise((r) => setTimeout(r, 900));
      uiServer.listen(uiPort, "127.0.0.1");
      return;
    }
  }
  console.error(`[gemini-hand-open] 本地控制台端口 ${uiPort} 启动失败：${err.message}`);
  process.exit(1);
});

uiServer.listen(uiPort, "127.0.0.1", () => {
  const localUrl = `http://127.0.0.1:${uiPort}`;
  console.log(`\n=======================================================`);
  console.log(`  gemini-hand-open v${VERSION} 已启动！`);
  console.log(`  本地控制台：${localUrl}`);
  console.log(`  专属 MCP 地址：${mcpEndpointUrl()}`);
  console.log(`=======================================================\n`);
  if (process.argv.includes("--open")) {
    try {
      const cmd = IS_WIN ? ["cmd", ["/c", "start", "", localUrl]]
        : process.platform === "darwin" ? ["open", [localUrl]]
          : ["xdg-open", [localUrl]];
      const child = spawn(cmd[0], cmd[1], { detached: true, stdio: "ignore", windowsHide: true });
      child.unref();
    } catch {}
  }
  connectRelay();
});
