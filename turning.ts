#!/usr/bin/env node
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const env = process.env;
const num = (key: string, fallback: number) => Number(env[key] ?? fallback);

const CFG = {
  baseUrl: (env.JEV_BASE_URL ?? "").replace(/\/+$/, ""),
  apiKey: env.JEV_API_KEY ?? "",
  model: env.JEV_MODEL ?? "systemone",
  timeoutMs: num("SESSION_GUARD_TIMEOUT_MS", 20_000),
  minContextBytes: num("SESSION_GUARD_MIN_CONTEXT_BYTES", 20_000),
  minConfidence: num("SESSION_GUARD_MIN_CONFIDENCE", 0.7),
  pendingTtlMs: 600_000,
  staleBusyMs: 300_000,
  headBytes: 32_768,
  tailBytes: 262_144,
  tailTurns: 12,
  stateDir: env.SESSION_GUARD_STATE_DIR ?? join(homedir(), ".claude", "session-guard"),
  debug: env.SESSION_GUARD_DEBUG === "1",
};

interface HookInput {
  session_id: string;
  transcript_path?: string;
  hook_event_name: string;
  prompt?: string;
}

interface State {
  status: "idle" | "busy";
  updatedAt: number;
  pending?: { hash: string; ts: number };
}

interface Verdict {
  relation: "continuation" | "related" | "unrelated";
  confidence: number;
  reason: string;
}

interface Turn {
  role: "user" | "assistant";
  text: string;
}

const RELATIONS = new Set(["continuation", "related", "unrelated"]);

const SYSTEM_PROMPT = `你是「会话路由判断器」。给你某个编程助手会话的历史摘要和用户的新请求，判断历史对完成新请求是否有帮助。

relation 取值：
- continuation：新请求是对上文的直接延续、追问、修正或引用（如"再改一下""上面那个函数"）
- related：同一项目/主题，历史里的文件、决策、背景对新任务有参考价值
- unrelated：新任务与历史明显无关（不同项目、不同主题），且没有任何指代或依赖历史的迹象，带着历史只会增加无用上下文

原则：拿不准时一律判 related，宁可不切换也不要误切换。

只输出一个 JSON 对象，不要任何其他文字：
{"relation":"continuation|related|unrelated","confidence":0到1的数字,"reason":"不超过40字的中文理由"}`;

const log = (...args: unknown[]) => CFG.debug && console.error("[session-guard]", ...args);
const sha = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const statePath = (id: string) => join(CFG.stateDir, `${id.replace(/[^\w-]/g, "_")}.json`);

function loadState(id: string): State | null {
  try {
    return JSON.parse(readFileSync(statePath(id), "utf8"));
  } catch {
    return null;
  }
}

function saveState(id: string, state: State): void {
  try {
    mkdirSync(CFG.stateDir, { recursive: true });
    writeFileSync(statePath(id), JSON.stringify(state));
  } catch (e) {
    log("saveState failed", e);
  }
}

function readRange(fd: number, start: number, length: number): string {
  const buf = Buffer.allocUnsafe(length);
  return buf.toString("utf8", 0, readSync(fd, buf, 0, length, start));
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const b of content) if (b?.type === "text" && typeof b.text === "string") out += `${out ? "\n" : ""}${b.text}`;
  return out;
}

function toTurn(line: string): Turn | null {
  if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) return null;
  if (line.includes('"tool_result"')) return null;
  let e: any;
  try {
    e = JSON.parse(line);
  } catch {
    return null;
  }
  if ((e.type !== "user" && e.type !== "assistant") || e.isSidechain || e.isMeta) return null;
  const text = textOf(e.message?.content).trim();
  return text && !(e.type === "user" && text.startsWith("<")) ? { role: e.type, text } : null;
}

function digest(path: string, size: number, prompt: string): string | null {
  const fd = openSync(path, "r");
  try {
    const whole = size <= CFG.headBytes + CFG.tailBytes;
    const tailLines = readRange(fd, whole ? 0 : size - CFG.tailBytes, whole ? size : CFG.tailBytes).split("\n");
    if (!whole) tailLines.shift();

    const tail: Turn[] = [];
    for (let i = tailLines.length - 1; i >= 0 && tail.length <= CFG.tailTurns; i--) {
      const t = toTurn(tailLines[i]);
      if (t) tail.push(t);
    }
    tail.reverse();
    if (tail.at(-1)?.role === "user" && tail.at(-1)!.text === prompt) tail.pop();
    if (tail.length < 2) return null;
    const recent = tail.slice(-CFG.tailTurns);

    const headLines = whole ? tailLines : readRange(fd, 0, CFG.headBytes).split("\n").slice(0, -1);
    let first: Turn | null = null;
    for (const line of headLines) {
      const t = toTurn(line);
      if (t?.role === "user") {
        first = t;
        break;
      }
    }

    const lines: string[] = [];
    if (first && !recent.some((t) => t.text === first!.text)) {
      lines.push(`[会话起点] 用户: ${clip(first.text, 600)}`, "……（中间省略）");
    }
    for (const t of recent) lines.push(`${t.role === "user" ? "用户" : "助手"}: ${clip(t.text, 500)}`);
    return lines.join("\n");
  } finally {
    closeSync(fd);
  }
}

async function judge(history: string, prompt: string): Promise<Verdict | null> {
  if (!CFG.baseUrl || !CFG.apiKey) return null;
  try {
    const res = await fetch(`${CFG.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${CFG.apiKey}` },
      body: JSON.stringify({
        model: CFG.model,
        temperature: 0,
        max_tokens: 120,
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: `<history>\n${history}\n</history>\n\n<new_request>\n${prompt}\n</new_request>` },
        ],
      }),
      signal: AbortSignal.timeout(CFG.timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data: any = await res.json();
    const match = String(data?.choices?.[0]?.message?.content ?? "").match(/\{[\s\S]*\}/);
    if (!match) return null;
    const v = JSON.parse(match[0]);
    if (!RELATIONS.has(v.relation)) return null;
    return { relation: v.relation, confidence: Number(v.confidence) || 0, reason: String(v.reason ?? "") };
  } catch (e) {
    log("judge failed", e);
    return null;
  }
}

async function onPrompt(input: HookInput, state: State | null): Promise<void> {
  const id = input.session_id;
  const path = input.transcript_path;
  const prompt = (input.prompt ?? "").trim();
  const now = Date.now();
  const hash = sha(prompt);
  const markBusy = () => saveState(id, { status: "busy", updatedAt: now });

  if (state?.pending?.hash === hash && now - state.pending.ts < CFG.pendingTtlMs) return markBusy();

  let size = 0;
  let mtime = 0;
  if (path) {
    try {
      const s = statSync(path);
      size = s.size;
      mtime = s.mtimeMs;
    } catch {}
  }

  const idle = !state || state.status === "idle" || now - mtime > CFG.staleBusyMs;
  if (!idle || !path || size < CFG.minContextBytes) return markBusy();

  const history = digest(path, size, prompt);
  if (!history) return markBusy();

  const verdict = await judge(history, prompt);
  log("verdict", verdict);

  if (verdict?.relation === "unrelated" && verdict.confidence >= CFG.minConfidence) {
    saveState(id, { status: "idle", updatedAt: now, pending: { hash, ts: now } });
    const reason = [
      `⚠️ 这条新请求与当前会话的历史关联很小（${verdict.reason}）。`,
      `继续沿用会带上约 ${(size / 1024).toFixed(0)}KB 的无关对话记录，既浪费 token，也可能干扰判断。`,
      "",
      "建议二选一：",
      "  1. 输入 /clear（或退出后重新运行 claude）开启新会话，再发送这条请求 ← 推荐",
      `  2. 仍要沿用当前会话：把刚才那条请求原样再发送一次（${CFG.pendingTtlMs / 60_000} 分钟内有效）`,
    ].join("\n");
    process.stdout.write(JSON.stringify({ decision: "block", reason }));
    return;
  }

  markBusy();
}

async function main(): Promise<void> {
  const input: HookInput = JSON.parse(readFileSync(0, "utf8"));
  const id = input.session_id;

  if (input.hook_event_name === "SessionStart") {
    saveState(id, { status: "idle", updatedAt: Date.now() });
    return;
  }

  const state = loadState(id);
  if (input.hook_event_name === "Stop") {
    saveState(id, { status: "idle", updatedAt: Date.now(), pending: state?.pending });
  } else if (input.hook_event_name === "UserPromptSubmit") {
    await onPrompt(input, state);
  }
}

main().catch((e) => {
  log("fatal", e);
  process.exit(0);
});
