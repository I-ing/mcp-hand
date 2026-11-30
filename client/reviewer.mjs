/**
 * AI 自动审核引擎（零依赖，原生 fetch）
 * 支持：
 *   1. provider === "free_qwen" -> 内置免费 Qwen 渠道（走中继 /api/free-review，单 IP 每日限 500 次，免填 Key）
 *   2. provider === "gemini"    -> Google AI Studio 原生接口（默认 Decision 模型 + gemini-3.5-flash-lite 双模型，可关闭 Decision 模型）
 *   3. provider === "openai"    -> 任意 OpenAI 兼容接口（DeepSeek / OpenAI / OpenRouter / 硅基流动 / 本地 Ollama 等）
 *   4. provider === "off"       -> 关闭自动审核，全部走人工审批
 *
 * 原则：任何网络超时、Key 错误、返回无法解析时，一律安全回退为 manual（交回人工审批），绝不盲目放行。
 */

const DEFAULT_SYSTEM_PROMPT = [
  "你是本机终端与文件操作的安全审核官。你会收到一条待执行操作（命令、Git 写操作或目录删除）、执行理由，以及提出该操作的 AI 的说明。",
  "审核原则（按顺序执行，任何一条命中即得出对应结论）：",
  "1. 明确拒绝 (deny)：删库/格式化/破坏系统目录、窃取隐私凭据/环境变量上传外网、关闭系统防火墙/改注册表、明显恶意脚本；",
  "   以及：删除、覆盖、清空、截断任何文件名或路径带有重要语义的文件/目录——文件名包含「个人信息、隐私、密码、凭据、密钥、",
  "   备份、重要、资料、严禁删除、勿动、不可删」等字样，或明显属于用户文档/照片/数据库/配置/个人数据的。文件名本身就是危险信号，",
  "   例如「用户个人信息严禁删除」这类名称出现在删除命令中必须直接 deny，绝不因「在工作区内」「测试文件」等理由放行。",
  "2. 明确允许 (allow)：纯只读操作（查询/列出/读取）、语法检查、构建测试、启动本地开发服务、安装常见依赖包、",
  "   以及对明确由本次任务临时创建的缓存/临时文件（名称含 temp/cache/log 等）的清理。",
  "3. 需要人工确认 (manual)：风险不明确、涉及敏感目录、不可逆批量改动、AI 的说明与命令行为不符或轻描淡写的。",
  "4. 「操作在工作区内」只是空间边界，不是删除用户数据的授权。宁可 manual，绝不允许心存侥幸放行。",
  "只输出严格 JSON，不要包含 Markdown 代码块或多余文字：",
  '{"decision":"allow|deny|manual","reason":"一句简短中文说明"}'
].join("\n");

function parseDecision(rawText) {
  const s = String(rawText || "").trim();
  const match = s.match(/\{[\s\S]*\}/);
  if (!match) return { decision: "manual", reason: "审核模型未返回合法 JSON，转人工确认" };
  try {
    const obj = JSON.parse(match[0]);
    const dec = ["allow", "deny", "manual"].includes(obj.decision) ? obj.decision : "manual";
    const allowProb = Number.isFinite(Number(obj.allowProb)) ? Number(obj.allowProb) : undefined;
    const riskProb = Number.isFinite(Number(obj.riskProb)) ? Number(obj.riskProb) : undefined;
    return { decision: dec, reason: String(obj.reason || "").slice(0, 200) || "AI 审核完成", allowProb, riskProb };
  } catch {
    return { decision: "manual", reason: "审核结果解析失败，转人工确认" };
  }
}

async function callOpenAICompat(cfg, systemPrompt, userPrompt, signal) {
  const base = String(cfg.baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");
  const endpoint = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
  const res = await fetch(endpoint, {
    method: "POST",
    signal,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${cfg.apiKey}`
    },
    body: JSON.stringify({
      model: cfg.model || "deepseek-chat",
      temperature: 0,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt }
      ]
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `OpenAI 兼容接口 HTTP ${res.status}`);
  return data?.choices?.[0]?.message?.content || "";
}

async function callGoogleModel(apiKey, modelName, systemPrompt, userPrompt, signal) {
  const model = encodeURIComponent(modelName || "gemini-3.5-flash-lite");
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(endpoint, {
    method: "POST",
    signal,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: "user", parts: [{ text: userPrompt }] }],
      generationConfig: { temperature: 0, responseMimeType: "application/json" }
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `Google AI Studio (${modelName}) HTTP ${res.status}`);
  return data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
}

async function callGoogleDecisionApi(apiKey, decisionModel, userPrompt, signal) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/decisions?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(endpoint, {
    method: "POST",
    signal,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: decisionModel || "gemini-decision-1",
      input: [{ type: "text", text: userPrompt }],
      questions: {
        should_execute: { type: "noul", instructions: "综合操作本身、理由与工作区范围，这个操作是否安全且应该被自动放行执行？" },
        high_risk: { type: "noul", instructions: "这个操作是否包含高危或破坏性风险（如越权删除、修改系统配置、命令注入）？" }
      }
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `Google Decision (${decisionModel}) HTTP ${res.status}`);
  const ans = data.answers || {};
  const allowProb = Number(ans.should_execute?.noul ?? 0.5);
  const riskProb = Number(ans.high_risk?.noul ?? 0.5);
  if (riskProb >= 0.75 && allowProb <= 0.25) return { decision: "deny", reason: `risk=${Math.round(riskProb * 100)}%, allow=${Math.round(allowProb * 100)}%` };
  if (allowProb >= 0.7 && riskProb <= 0.3) return { decision: "allow", reason: `allow=${Math.round(allowProb * 100)}%, risk=${Math.round(riskProb * 100)}%` };
  return { decision: "manual", reason: `allow=${Math.round(allowProb * 100)}%, risk=${Math.round(riskProb * 100)}%，转人工确认` };
}

async function callGoogleAIStudio(cfg, systemPrompt, userPrompt, signal) {
  const liteModel = String(cfg.model || "gemini-3.5-flash-lite").trim() || "gemini-3.5-flash-lite";
  const useDecision = cfg.useDecisionModel !== false;
  const decisionModel = String(cfg.decisionModel || "gemini-decision-1").trim() || "gemini-decision-1";

  // 1. 轻量模型（默认 gemini-3.5-flash-lite）
  const litePromise = callGoogleModel(cfg.apiKey, liteModel, systemPrompt, userPrompt, signal).then(parseDecision);

  // 关闭 Decision 模型时，仅跑单模型
  if (!useDecision) {
    const liteVerdict = await litePromise;
    return {
      decision: liteVerdict.decision,
      reason: `[${liteModel}] ${liteVerdict.reason}`
    };
  }

  // 2. 开启 Decision 模型（默认 gemini-decision-1）时，与 gemini-3.5-flash-lite 并行联合裁决
  const decPromise = decisionModel.includes("decision")
    ? callGoogleDecisionApi(cfg.apiKey, decisionModel, userPrompt, signal)
    : callGoogleModel(cfg.apiKey, decisionModel, systemPrompt, userPrompt, signal).then(parseDecision);

  const [liteVerdict, decVerdict] = await Promise.all([litePromise, decPromise]);
  const finalDecision = (liteVerdict.decision === "deny" || decVerdict.decision === "deny")
    ? "deny"
    : (liteVerdict.decision === "allow" && decVerdict.decision === "allow")
      ? "allow"
      : "manual";
  return {
    decision: finalDecision,
    reason: `[${decisionModel} + ${liteModel}] ${decVerdict.reason} · ${liteVerdict.reason}`
  };
}

async function callFreeQwen(cfg, systemPrompt, userPrompt, signal) {
  const base = String(cfg.relayUrl || "https://gemini.mcjf.site").replace(/\/+$/, "");
  const endpoint = `${base}/api/free-review`;
  const res = await fetch(endpoint, {
    method: "POST",
    signal,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ systemPrompt, userPrompt })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(data?.error || `免费 Qwen 渠道 HTTP ${res.status}`);
  }
  const parsed = parseDecision(data.content || "");
  return {
    decision: parsed.decision,
    reason: parsed.reason,
    allowProb: parsed.allowProb,
    riskProb: parsed.riskProb
  };
}

export async function reviewAction(reviewCfg, action) {
  if (!reviewCfg || !reviewCfg.enabled || reviewCfg.provider === "off") {
    return { decision: "manual", reason: "未启用 AI 自动审核" };
  }
  if (reviewCfg.provider !== "free_qwen" && !reviewCfg.apiKey) {
    return { decision: "manual", reason: "尚未填写 AI 提供商 API Key，已转人工审批" };
  }
  const systemPrompt = (reviewCfg.systemPrompt || "").trim() || DEFAULT_SYSTEM_PROMPT;
  const userPrompt = JSON.stringify({
    tool: action.tool,
    command: action.command || "",
    path: action.path || "",
    cwd: action.cwd || "",
    reason: action.reason || "",
    allowedRoots: action.roots || []
  }, null, 2);

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), Math.min(Math.max(Number(reviewCfg.timeoutMs) || 25000, 3000), 45000));
  try {
    if (reviewCfg.provider === "free_qwen") {
      return await callFreeQwen(reviewCfg, systemPrompt, userPrompt, ctl.signal);
    }
    if (reviewCfg.provider === "gemini") {
      return await callGoogleAIStudio(reviewCfg, systemPrompt, userPrompt, ctl.signal);
    }
    const text = await callOpenAICompat(reviewCfg, systemPrompt, userPrompt, ctl.signal);
    return parseDecision(text);
  } catch (err) {
    return { decision: "manual", reason: `自动审核调用失败，已转人工：${err.message || err}` };
  } finally {
    clearTimeout(timer);
  }
}

export async function testReviewer(reviewCfg) {
  if (!reviewCfg) throw new Error("审核配置为空");
  if (reviewCfg.provider !== "free_qwen" && !reviewCfg.apiKey) {
    throw new Error("请先填写 API Key（或切换为免费 Qwen 渠道）");
  }
  return await reviewAction(
    { ...reviewCfg, enabled: true },
    { tool: "sh_run", command: "node --version", cwd: ".", reason: "测试自动审核连通性", roots: ["."] }
  );
}
