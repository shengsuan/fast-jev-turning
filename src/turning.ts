#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const env = process.env;

const toEnvKey = (camel: string): string => camel.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase();
const option = (camel: string): string | undefined => env[`CLAUDE_PLUGIN_OPTION_${toEnvKey(camel)}`] || undefined;
const str = (camel: string, envKey: string): string | undefined => option(camel) ?? (env[envKey] || undefined);
const num = (camel: string, envKey: string, fallback: number): number => {
  const raw = option(camel) ?? env[envKey];
  const n = Number(raw);
  return raw === undefined || raw === "" || Number.isNaN(n) ? fallback : n;
};

const CFG = {
  apiUrl: str("baseUrl", "TYPESAFE_BASE_URL") ?? "https://api.typesafe.ai/v1/systemone",
  apiKey: str("apiKey", "TYPESAFE_API_KEY") ?? "",
  model: str("model", "TYPESAFE_MODEL") ?? "jev-latest",
  enabled: (option("enabled") ?? env.FAST_JEV_TURNING_ENABLE) !== "false",
  timeoutMs: num("timeoutMs", "SESSION_GUARD_TIMEOUT_MS", 20_000),
  minContextBytes: num("minContextBytes", "SESSION_GUARD_MIN_CONTEXT_BYTES", 20_000),
  minUnrelated: num("minUnrelated", "SESSION_GUARD_MIN_UNRELATED_PROB", 0.7),
  pendingTtlMs: 600_000,
  staleBusyMs: 300_000,
  headBytes: 32_768,
  tailBytes: 262_144,
  tailTurns: 12,
  injectDelayMs: num("injectDelayMs", "SESSION_GUARD_INJECT_DELAY_MS", 600),
  clearTimeoutMs: 10_000,
  stateDir: env.SESSION_GUARD_STATE_DIR ?? join(homedir(), ".claude", "session-guard"),
  debug: env.SESSION_GUARD_DEBUG === "1",
};

interface HookInput {
  session_id: string;
  transcript_path?: string;
  hook_event_name: string;
  prompt?: string;
  source?: string;
}

interface State {
  status: "idle" | "busy";
  updatedAt: number;
  pending?: { hash: string; ts: number; prompt?: string; pane?: string };
  skipNext?: boolean;
}

interface RelayJob {
  pane: string;
  prompt: string;
  clear: boolean;
}

interface Turn {
  role: "user" | "assistant";
  text: string;
}

const QUESTIONS = {
  relation: {
    type: "choice",
    instructions: "Does conversation_history help complete new_request? Pick the option that describes their relationship.",
    criteria: {
      continuation: "new_request directly continues, follows up on, corrects, or refers back to the conversation",
      related: "new_request is about the same project or topic; files, decisions, or background in the conversation are useful for it",
      unrelated:
        "new_request is about a different project or topic and does not depend on the conversation; keeping the conversation only adds useless context",
    },
  },
};

const log = (...args: unknown[]) => CFG.debug && console.error("[session-guard]", ...args);
const sha = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const block = (reason: string): void => {
  process.stdout.write(JSON.stringify({ decision: "block", reason }));
};
const clearMarker = (pane: string) => join(CFG.stateDir, `cleared-${pane.replace(/\W/g, "_")}`);
const statePath = (id: string) => join(CFG.stateDir, `${id.replace(/[^\w-]/g, "_")}.json`);

function logError(e: unknown): void {
  try {
    mkdirSync(CFG.stateDir, { recursive: true });
    appendFileSync(join(CFG.stateDir, "error.log"), `${new Date().toISOString()} ${e instanceof Error ? e.stack : String(e)}\n`);
  } catch {}
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function loadState(id: string): State | null {
  try {
    return JSON.parse(readFileSync(statePath(id), "utf8"));
  } catch {
    return null;
  }
}

function saveState(id: string, state: State): void {
  try {
    writeFileSync(statePath(id), JSON.stringify(state));
  } catch (e) {
    logError(e);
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
      lines.push(`[Conversation start] User: ${clip(first.text, 600)}`, "…(omitted)");
    }
    for (const t of recent) lines.push(`${t.role === "user" ? "User" : "Assistant"}: ${clip(t.text, 500)}`);
    return lines.join("\n");
  } finally {
    closeSync(fd);
  }
}

async function judge(history: string, prompt: string): Promise<number | null> {
  if (!CFG.apiKey) {
    logError("TypeSafe API key 未配置（插件设置 apiKey 或 TYPESAFE_API_KEY），已跳过判断");
    return null;
  }
  try {
    const res = await fetch(CFG.apiUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${CFG.apiKey}` },
      body: JSON.stringify({
        model: CFG.model,
        state: { conversation_history: history, new_request: prompt },
        questions: QUESTIONS,
      }),
      signal: AbortSignal.timeout(CFG.timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${clip(await res.text(), 300)}`);
    const data: any = await res.json();
    const p = data?.answers?.relation?.probabilities?.unrelated;
    return typeof p === "number" ? p : null;
  } catch (e) {
    logError(e);
    return null;
  }
}

function tmux(...args: string[]): void {
  execFileSync("tmux", args, { stdio: "ignore" });
}

function startRelay(job: RelayJob): void {
  try {
    const file = join(CFG.stateDir, `relay-${Date.now()}.json`);
    writeFileSync(file, JSON.stringify(job));
    spawn(process.execPath, [fileURLToPath(import.meta.url), "--relay", file], { detached: true, stdio: "ignore" }).unref();
  } catch (e) {
    logError(e);
  }
}

async function relay(file: string): Promise<void> {
  const job: RelayJob = JSON.parse(readFileSync(file, "utf8"));
  rmSync(file, { force: true });
  await sleep(CFG.injectDelayMs);

  if (job.clear) {
    const marker = clearMarker(job.pane);
    rmSync(marker, { force: true });
    tmux("send-keys", "-t", job.pane, "/clear", "Enter");
    for (const deadline = Date.now() + CFG.clearTimeoutMs; Date.now() < deadline && !existsSync(marker); ) await sleep(100);
    if (!existsSync(marker)) throw new Error("等待 /clear 完成超时，已放弃发送");
    rmSync(marker, { force: true });
    await sleep(CFG.injectDelayMs);
  }

  tmux("set-buffer", "-b", "session-guard", "--", job.prompt);
  tmux("paste-buffer", "-p", "-r", "-d", "-b", "session-guard", "-t", job.pane);
  await sleep(150);
  tmux("send-keys", "-t", job.pane, "Enter");
}

async function onPrompt(input: HookInput, state: State | null): Promise<void> {
  const id = input.session_id;
  const path = input.transcript_path;
  const prompt = (input.prompt ?? "").trim();
  const now = Date.now();
  const hash = sha(prompt);
  const markBusy = () => saveState(id, { status: "busy", updatedAt: now });

  if (state?.skipNext) return markBusy();

  const pending = state?.pending;
  if (pending && now - pending.ts < CFG.pendingTtlMs) {
    if (pending.pane && pending.prompt && (prompt === "1" || prompt === "2")) {
      const fresh = prompt === "1";
      startRelay({ pane: pending.pane, prompt: pending.prompt, clear: fresh });
      saveState(id, { status: "idle", updatedAt: now, pending: fresh ? undefined : { ...pending, ts: now } });
      return block(fresh ? "🔄 正在新开会话并发送刚才的请求…" : "▶️ 继续使用当前会话，正在发送刚才的请求…");
    }
    if (pending.hash === hash) return markBusy();
  }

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

  const unrelated = await judge(history, prompt);
  log("P(unrelated)", unrelated);

  if (unrelated !== null && unrelated >= CFG.minUnrelated) {
    const pane = env.TMUX && env.TMUX_PANE ? env.TMUX_PANE : undefined;
    saveState(id, { status: "idle", updatedAt: now, pending: { hash, ts: now, ...(pane && { prompt, pane }) } });
    const head = [
      `⚠️ 这条新请求与当前会话的历史关联很小（模型判定无关的概率 ${Math.round(unrelated * 100)}%）。`,
      `继续沿用会带上约 ${(size / 1024).toFixed(0)}KB 的无关对话记录，既浪费 token，也可能干扰判断。`,
      "",
    ];
    const options = pane
      ? ["请回复数字选择：", "  1  新开会话，并自动发送刚才的请求（推荐）", "  2  继续使用当前会话，直接发送刚才的请求"]
      : [
          "当前终端不在 tmux 中，无法自动切换，请二选一：",
          "  1. 输入 /clear（或退出后重新运行 claude）开启新会话，再发送这条请求 ← 推荐",
          `  2. 仍要沿用当前会话：把刚才那条请求原样再发送一次（${CFG.pendingTtlMs / 60_000} 分钟内有效）`,
        ];
    return block([...head, ...options].join("\n"));
  }

  markBusy();
}

async function main(): Promise<void> {
  if (!CFG.enabled) return;
  mkdirSync(CFG.stateDir, { recursive: true });
  const input: HookInput = JSON.parse(await readStdin());
  const id = input.session_id;

  if (input.hook_event_name === "SessionStart") {
    saveState(id, { status: "idle", updatedAt: Date.now(), skipNext: input.source === "resume" });
    if (input.source === "clear" && env.TMUX_PANE) writeFileSync(clearMarker(env.TMUX_PANE), "");
    return;
  }

  const state = loadState(id);
  if (input.hook_event_name === "Stop") {
    saveState(id, { status: "idle", updatedAt: Date.now(), pending: state?.pending });
  } else if (input.hook_event_name === "UserPromptSubmit") {
    await onPrompt(input, state);
  }
}

(process.argv[2] === "--relay" ? relay(process.argv[3]) : main()).catch((e) => {
  logError(e);
  process.exit(0);
});
