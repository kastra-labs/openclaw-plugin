import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emitAgentEvent, onAgentEvent } from "openclaw/plugin-sdk/agent-harness-runtime";
import { deriveInboundMessageHookContext, toPluginMessageContext, toPluginMessageReceivedEvent } from "openclaw/plugin-sdk/hook-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import plugin from "./index.js";
import * as observations from "./observations.js";
import type { Capability } from "./observation-client.js";

const host = "2026.9.2";
const platform = `${process.platform}-${process.arch}`;
const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const all: Capability[] = ["sessions", "tools", "lifecycle", "parents", "messages", "delivery"];
const binding = "fccccbff-d939-48ab-a338-397988d21aa4";
const sessionKey = "agent:main:private-session";
const runId = "private-run";
const target = { sessionKey, sessionId: "private-transcript", agentId: "private-agent" };
const tool = { sessionKey, sessionId: target.sessionId, runId, stream: "tool", data: { phase: "start", toolCallId: "private-call", args: "private-args" } };
const transport = { sessionKey, channelId: "private-channel", accountId: "private-account", conversationId: "private-chat" };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const register = observations.registerObservations;
const requests: { method: string; url: string; headers: IncomingHttpHeaders; raw: string }[] = [];
const posts = () => requests.filter(r => r.method === "POST");
const waitFor = (count: number) => vi.waitFor(() => expect(posts()).toHaveLength(count));
const services: any[] = [];
const grant = JSON.stringify({ schema_version: 1, revision: 17, capabilities: all });
const user = { target, runId, messageId: "private-prompt-id", message: { role: "user", content: "private-prompt" } };
const answer = { target, runId, messageId: "private-answer-id",
  message: { role: "assistant", phase: "final_answer", stopReason: "stop", content: "private-answer" } };
let dir: string, base: string, server: ReturnType<typeof createServer>;
let get: { status?: number; body?: string; cache?: string; stall?: boolean };
let receiptGrant: typeof get;
let preflight: typeof get;
let preflightGate: Promise<void> | undefined;
let userGate: Promise<void> | undefined;
let receipt: number;
function config(line = `openclaw_observation_binding = "${binding}"`, token = "dh_fixture") {
  writeFileSync(join(dir, "config.toml"), `device_handle = "${token}"\napi_base_url = "${base}"\n${line}\n`);
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "kastra-observations-"));
  vi.stubEnv("KASTRA_CONFIG", join(dir, "config.toml"));
  vi.stubEnv("KASTRA_EDGE_CONFIG", undefined);
  requests.length = 0;
  get = {};
  receiptGrant = { body: JSON.stringify({ schema_version: 2, revision: 23, capabilities: ["tool_receipts"] }) };
  preflight = {};
  preflightGate = undefined;
  userGate = undefined;
  receipt = 204;
  server = createServer(async (req, res) => {
    req.setEncoding("utf8");
    let raw = "";
    for await (const chunk of req) raw += chunk;
    requests.push({ method: req.method!, url: req.url!, headers: req.headers, raw });
    res.setHeader("location", "/redirect");
    if (req.url === "/prefix/v1/hooks/evaluate") {
      res.setHeader("X-Kastra-Evaluation-Surface", "agent_hook");
      res.end(JSON.stringify({ success: true, data: { decision: "DENY", reason: "policy" } }));
    } else if (req.method === "GET" || req.headers["x-kastra-reply-preflight"]) {
      const response = req.method !== "GET" ? preflight : req.headers["x-kastra-observation-schema"] === "2" ? receiptGrant : get;
      if (response.stall) return;
      if (req.headers["x-kastra-reply-preflight"]) await preflightGate;
      res.writeHead(response.status ?? 200, { "Cache-Control": response.cache ?? "no-store", "Content-Type": "application/json" });
      res.end(response.body ?? (req.method === "GET" ? grant : '{"policy_revision":29}') + "\n");
    } else {
      if (userGate && raw.includes('"user_message"')) await userGate;
      res.writeHead(receipt);
      res.end();
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}/prefix`;
  config();
});
afterEach(async () => {
  for (const service of services.splice(0)) service.stop();
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

// The only qualification is injected in this test process. Use the package
// entry, the installed SDK's agent event bus and real loopback HTTP.
async function start(opts: { production?: boolean; allowed?: readonly Capability[]; finalReplies?: true; plugin?: string; runtime?: string;
  userSource?: "inbound" | "gateway"; callIdIsAttempt?: true; buildHost?: string; platform?: string; config?: Record<string, unknown> } = {}) {
  const hooks: Record<string, (...args: any[]) => any> = {};
  const off = vi.fn();
  const events = {
    onAgentEvent: vi.fn((handle: any) => { hooks.agent = handle; return onAgentEvent(handle); }),
    onSessionTranscriptUpdate: vi.fn((handle: any) => { hooks.transcript = handle; return off; }),
  };
  let service: any;
  const api = {
    registrationMode: "full", version: opts.plugin ?? version, runtime: { version: opts.runtime ?? host, events, state: { resolveStateDir: () => dir } },
    config: {}, pluginConfig: { observeActivity: true, ...opts.config }, logger: { warn: vi.fn() },
    on(name: string, fn: any) { expect(hooks[name]).toBeUndefined(); hooks[name] = fn; },
    registerService(s: any) { services.push(s); service = s; },
  };
  const spy = opts.production ? undefined : vi.spyOn(observations, "registerObservations").mockImplementation(a =>
    register(a, [{ plugin: version, host: opts.buildHost ?? host, platform: opts.platform ?? platform,
      capabilities: opts.allowed ?? all, callIdIsAttempt: opts.callIdIsAttempt, finalReplies: opts.finalReplies, userSource: opts.userSource }]));
  (plugin as any).register(api);
  spy?.mockRestore();
  await service?.start();
  return { hooks, service, off, api };
}

const inboundBuild = { finalReplies: true, userSource: "inbound" } as const;
const inbound = { ...transport, runId, messageId: "private-native-id", from: "sender", content: "private-prompt", isGroup: false };
const llm = { runId, sessionId: target.sessionId, provider: "openai", model: "test", imagesCount: 0,
  prompt: "private-prompt", historyMessages: ["private-history"] };
const agent = { ...target, runId, trigger: "user" };
const signed = { ...answer, message: { role: "assistant", stopReason: "stop", content: [
  { type: "text", text: "Final reply", textSignature: '{"v":1,"id":"a","phase":"final_answer"}' },
] } };

const gatewayBuild = { buildHost: "2026.11.6", runtime: "2026.11.6", userSource: "gateway", finalReplies: true } as const;
const committed = { target, messageId: user.messageId, message: {
  role: "user", idempotencyKey: `${runId}:user`, provenance: { kind: "external_user" },
} };
const model = { ...target, runId, callId: "private-model-call", provider: "openai", model: "test" };

const receiptBuild = { allowed: ["tools", "sessions", "tool_receipts"] } as const;
const exec = { ...agent, toolName: "exec", toolCallId: tool.data.toolCallId, attemptId: "first" };

it("negotiates opaque v2 failures independently, preserving the v1 join keys and distinct retries and nested agents", async () => {
  const { hooks, api } = await start(receiptBuild);
  hooks.agent({ ...tool, seq: 1, data: { ...tool.data, attemptId: exec.attemptId } });
  await waitFor(1);
  expect(requests.every(r => !r.headers["x-kastra-observation-schema"])).toBe(true);
  const legacy = JSON.parse(posts()[0].raw);
  expect(legacy.attempt_id).toMatch(uuid);
  const read = vi.fn(() => { throw new Error("private-input"); });
  const actors = [exec, { ...exec, attemptId: "private-retry" }, { ...exec, runId: "private-run:retry-1" },
    { ...exec, sessionId: "private-reset" }, { ...exec, toolCallId: "private-second-call" },
    { ...exec, sessionKey: "agent:main:subagent:private-child", sessionId: "private-child", runId: "private-child-run" }];
  for (const ctx of actors) {
    const event = { ...ctx, error: "private-error timeout cancelled", get params() { return read(); },
      result: { get content() { return read(); }, details: { runId: "private-other", status: "accepted" } } };
    expect(hooks.after_tool_call(event, ctx)).toBeUndefined();
    hooks.after_tool_call({ ...ctx, result: { isError: true } }, ctx);
    await waitFor(actors.indexOf(ctx) + 2);
  }
  expect(read).not.toHaveBeenCalled();
  expect(api.logger.warn).not.toHaveBeenCalled();
  expect(requests).toHaveLength(2 + actors.length * 2);
  expect(JSON.stringify(requests)).not.toContain("private-");
  for (const r of requests.slice(2)) {
    expect(r.headers["x-kastra-observation-schema"]).toBe("2");
    expect(r.headers["x-kastra-observation-revision"]).toBe(r.method === "POST" ? "23" : undefined);
    expect(Object.keys(r.headers).some(k => k.startsWith("x-kastra-reply"))).toBe(false);
  }
  const rows = posts().slice(1).map(r => JSON.parse(r.raw));
  for (const row of rows) expect(row).toEqual({ schema_version: 2, kind: "tool_receipt", stage: "tool", outcome: "failed", reason: "tool_error",
    ...Object.fromEntries(["session_id", "run_id", "call_id", "attempt_id", "occurrence_id"].map(k => [k, expect.stringMatching(uuid)])) });
  for (const key of ["session_id", "run_id", "call_id"]) {
    expect(rows[0][key]).toBe(legacy[key]);
    expect(rows[1][key]).toBe(legacy[key]);
  }
  expect(rows[0].attempt_id).toBe(legacy.attempt_id);
  for (const key of ["attempt_id", "occurrence_id"]) expect(new Set(rows.map(row => row[key])).size).toBe(rows.length);
});

it("joins a stamped child across stream and after-tool callbacks without attributing it to the parent", async () => {
  const { hooks } = await start({ allowed: [...receiptBuild.allowed, "parents"] });
  const child = { sessionKey: "agent:main:subagent:private-child", runId: "private-child-run", sessionId: "private-child-id" };
  const spawn = { ...exec, toolName: "sessions_spawn" };
  const accepted = { runId: child.runId, childSessionKey: child.sessionKey, status: "accepted" };
  hooks.after_tool_call({ ...spawn, result: { details: accepted } }, spawn);
  hooks.subagent_spawned(accepted, { ...accepted, requesterSessionKey: exec.sessionKey });
  hooks.model_call_started({ ...model, ...child }, child);
  hooks.agent({ ...child, sessionId: undefined, seq: 1, stream: "tool",
    data: { name: "exec", phase: "result", isError: true, toolCallId: exec.toolCallId, attemptId: exec.attemptId } });
  hooks.after_tool_call({ toolName: "exec", error: "private-error", toolCallId: exec.toolCallId }, { ...exec, ...child });
  hooks.after_tool_call({ toolName: "exec", error: "private-error", toolCallId: "wrong" }, { ...exec, runId: child.runId, toolCallId: "wrong" });
  await waitFor(3);
  const rows = posts().map(r => JSON.parse(r.raw));
  const parent = rows.find(r => r.kind === "parent");
  const result = rows.find(r => r.kind === "tool_result");
  expect(rows.find(r => r.kind === "tool_receipt")).toMatchObject({ session_id: parent.session_id,
    run_id: parent.run_id, call_id: result.call_id, outcome: "failed" });
  expect(requests).toHaveLength(6);
});

it("pairs out-of-order parallel stream errors and hook retries by exact attempt and incarnation", async () => {
  const { hooks } = await start(receiptBuild);
  const retry = { ...exec, attemptId: "retry" };
  const parallel = { ...exec, toolCallId: "parallel" };
  const result = { details: { status: "completed", exitCode: 0 } };
  const calls = [exec, parallel, retry];
  for (const [i, ctx] of calls.entries()) {
    hooks.agent({ ...tool, sessionId: undefined, seq: i + 1, data: { ...ctx, phase: "start" } });
    await waitFor(i + 1);
  }
  const starts = posts().map(p => JSON.parse(p.raw));
  hooks.after_tool_call({ ...retry, result }, retry);
  for (const [i, ctx] of [...calls].reverse().entries()) {
    hooks.agent({ ...tool, sessionId: undefined, seq: i + 4, data: { ...ctx, name: "exec", phase: "result",
      error: ctx === exec ? "private-error" : undefined, result } });
  }
  hooks.after_tool_call({ ...exec, error: "private-error" }, exec);
  await waitFor(9);
  expect(requests).toHaveLength(18);
  expect(JSON.stringify(requests)).not.toContain("private-");
  expect(requests.every(r => r.headers["x-kastra-adapter-version"] === `${version}+openclaw.${host}.${platform}`)).toBe(true);
  const rows = posts().map(p => JSON.parse(p.raw));
  expect(new Set(starts.map(r => r.attempt_id)).size).toBe(3);
  for (const [i, start] of starts.entries()) {
    const same = rows.filter(r => r.attempt_id === start.attempt_id);
    expect(same.map(r => r.kind).sort()).toEqual(["tool_call", "tool_receipt", "tool_result"]);
    expect(same.find(r => r.kind === "tool_receipt")).toMatchObject(i === 0 ?
      { stage: "tool", outcome: "failed" } : { stage: "process", outcome: "succeeded" });
  }
});

it("rejects conflicting process signals and disputed stream identities without dropping v1 metadata", async () => {
  const { hooks } = await start(receiptBuild);
  for (const [i, details] of [
    { timedOut: true, exitCode: 0 }, { timedOut: true, noOutputTimedOut: "false" },
    { timedOut: true, exitReason: "overall-timeout", failureKind: "signal" },
    { noOutputTimedOut: true, exitReason: "overall-timeout" }, { exitReason: "signal", exitSignal: 0 },
    { exitReason: "manual-cancel", failureKind: "runtime-error" }, { exitCode: 1, failureKind: "overall-timeout" },
  ].entries()) hooks.after_tool_call({ toolName: "exec", result: { details: { status: "failed", ...details } } }, { ...exec, attemptId: `bad-${i}` });
  const disputed = [{ aborted: true }, { agentId: "wrong" }, { sessionId: "wrong" }, { sessionId: null }];
  for (const [i, data] of disputed.entries()) hooks.agent({ ...tool, agentId: agent.agentId, seq: i + 1,
    data: { ...tool.data, phase: "result", name: "exec", attemptId: `stream-${i}`, isError: true, ...data } });
  for (const [i, details] of [
    { exitReason: "manual-cancel", failureKind: "aborted" },
    { exitReason: "no-output-timeout", timedOut: true, noOutputTimedOut: true, exitSignal: "SIGTERM" },
    { exitReason: "exit", exitCode: 127, failureKind: "shell-command-not-found" },
  ].entries()) hooks.after_tool_call({ toolName: "exec", result: { details: { status: "failed", ...details } } }, { ...exec, attemptId: `ok-${i}` });
  await waitFor(7);
  expect(requests).toHaveLength(14);
  const rows = posts().map(p => JSON.parse(p.raw));
  expect(rows.filter(r => r.kind === "tool_result")).toHaveLength(4);
  expect(rows.filter(r => r.kind === "tool_receipt").map(r => r.outcome).sort()).toEqual(["failed", "interrupted", "timed_out"]);
});

it("does not post a receipt if its 15-second lifetime elapsed during discovery", async () => {
  const { hooks, api } = await start(receiptBuild);
  vi.spyOn(performance, "now").mockImplementation(() => requests.length ? 15_000 : 0);
  hooks.after_tool_call({ ...exec, error: "private-error" }, exec);
  await vi.waitFor(() => expect(api.logger.warn).toHaveBeenCalledWith("[kastra] Observation never sent: expired."));
  expect(requests.map(r => r.method)).toEqual(["GET"]);
});

it("joins native exec retries by qualified call ID even when nonzero exits report completed", async () => {
  const { hooks } = await start({ ...receiptBuild, callIdIsAttempt: true });
  for (const [i, exitCode] of [0, 1, 1].entries()) {
    const toolCallId = `private-call-${i}`;
    const ctx = { ...agent, toolName: "exec", toolCallId };
    hooks.agent({ ...tool, ...agent, seq: i + 1, data: { name: "exec", phase: "result", toolCallId, isError: false } });
    await waitFor(2 * i + 1);
    const event = { ...ctx, result: { details: { status: "completed", exitCode } } };
    hooks.after_tool_call(event, ctx);
    hooks.after_tool_call(event, ctx);
    hooks.after_tool_call({ ...event, attemptId: null, error: "unexpected" }, ctx);
    await waitFor(2 * i + 2);
  }
  await waitFor(6);
  const rows = posts().map(p => JSON.parse(p.raw));
  const results = rows.filter(r => r.kind === "tool_result");
  expect(new Set(results.map(r => r.attempt_id)).size).toBe(3);
  expect(results.map(r => rows.find(x => x.kind === "tool_receipt" && x.attempt_id === r.attempt_id)?.outcome))
    .toEqual(["succeeded", "failed", "failed"]);
});

it("keeps late tool metadata after a run abort without misreporting failure or cancelling a sibling", async () => {
  const { hooks } = await start({ ...receiptBuild, callIdIsAttempt: true });
  const ctx = { ...agent, toolName: "exec", toolCallId: tool.data.toolCallId };
  hooks.agent({ ...tool, seq: 1 });
  hooks.agent({ ...agent, stream: "lifecycle", seq: 2, data: { phase: "end", aborted: true } });
  hooks.after_tool_call({ ...ctx, error: "private-error" }, ctx);
  hooks.agent({ ...tool, seq: 3, data: { ...tool.data, phase: "result", name: "exec", isError: true } });
  const sibling = { ...ctx, runId: "other-run" };
  hooks.after_tool_call({ ...sibling, error: "private-error" }, sibling);
  await waitFor(3);
  const rows = posts().map(p => JSON.parse(p.raw));
  const pair = rows.filter(r => r.kind !== "tool_receipt");
  expect(pair.map(r => r.kind).sort()).toEqual(["tool_call", "tool_result"]);
  expect(pair[0].attempt_id).toMatch(uuid);
  expect(pair[0].attempt_id).toEqual(pair[1].attempt_id);
  expect(pair[0].call_id).toEqual(pair[1].call_id);
  expect(pair[0].run_id).toEqual(pair[1].run_id);
  const receipt = rows.find(r => r.kind === "tool_receipt");
  expect(receipt.outcome).toBe("failed");
  expect(receipt.run_id).not.toBe(pair[0].run_id);
});

it("requires terminal typed exec evidence, not a generic result, a spawn acceptance, or ambiguous identity", async () => {
  const { hooks } = await start(receiptBuild);
  const ambiguous = { ...exec, attemptId: undefined, toolCallId: "reused" };
  hooks.after_tool_call({ ...ambiguous, error: "private-error" }, ambiguous);
  for (const result of [undefined, "private-ok", { isError: false }, { success: true }, { details: { status: "accepted" } },
    { details: { status: "completed", exitCode: "0" } }, { details: { status: "running", exitCode: 0 } },
    { details: { status: "completed", exitCode: 0, timedOut: true } }]) hooks.after_tool_call({ ...exec, result }, exec);
  for (const ctx of [{ runId: "other" }, { toolCallId: "other" }, { sessionId: "other" }, { sessionKey: "other" },
    { attemptId: "other" }, { agentId: "other" }, { abortSignal: AbortSignal.abort() }]) {
    hooks.after_tool_call({ ...exec, attemptId: "first", error: "private-error" }, { ...exec, ...ctx });
  }
  hooks.after_tool_call({ toolName: "exec", error: "private-error" }, { ...exec, sessionId: undefined });
  const details = [{ status: "completed", exitCode: 0 }, { status: "completed", exitCode: 1 },
    { status: "failed", exitReason: "signal", exitCode: null }, { status: "failed", timedOut: true }];
  for (const d of details) hooks.after_tool_call({ ...exec, result: { details: d } }, exec);
  await waitFor(4);
  expect(requests).toHaveLength(8);
  const rows = posts().map(p => JSON.parse(p.raw));
  expect(new Set(rows.map(r => r.attempt_id)).size).toBe(1);
  expect(new Set(rows.map(r => r.occurrence_id)).size).toBe(4);
  expect(rows.map(r => `${r.stage}:${r.outcome}:${r.reason}`).sort()).toEqual([
    "process:failed:process_exit", "process:interrupted:process_exit", "process:succeeded:process_exit", "process:timed_out:timeout",
  ]);
});

it("never enables receipts through ordinary tool qualification or host configuration", async () => {
  const { hooks } = await start({ config: { toolReceipts: true } });
  hooks.after_tool_call({ ...exec, error: "private-error" }, exec);
  hooks.agent({ ...tool, seq: 1 });
  await waitFor(1);
  expect(requests).toHaveLength(2);
  expect(JSON.parse(posts()[0].raw).schema_version).toBe(1);
});

it.each([grant, '{"schema_version":2,"revision":1,"capabilities":["tools","tool_receipts"]}',
  '{"schema_version":2,"revision":1,"revision":2,"capabilities":["tool_receipts"]}'])
  ("rejects an invalid v2 discovery without fallback: %s", async body => {
    receiptGrant.body = body;
    const { hooks, api } = await start(receiptBuild);
    hooks.after_tool_call({ ...exec, error: "private-error" }, exec);
    await vi.waitFor(() => expect(api.logger.warn).toHaveBeenCalledWith("[kastra] Observation never sent."));
    expect(requests.map(r => r.method)).toEqual(["GET"]);
  });

it("requires a fresh v2 grant on retry and keeps uncertain acknowledgements private", async () => {
  const { hooks, api } = await start(receiptBuild);
  receipt = 503;
  hooks.after_tool_call({ ...exec, error: "private-error" }, exec);
  await waitFor(1);
  receiptGrant.status = 403;
  await vi.waitFor(() => expect(api.logger.warn.mock.calls).toEqual([["[kastra] Observation unconfirmed: cancelled."]]));
  expect(requests.map(r => r.method)).toEqual(["GET", "POST", "GET"]);
  expect(requests.every(r => r.headers["x-kastra-observation-schema"] === "2")).toBe(true);
});

it("requires a matching spawn, accepted tool result and child stamp at each depth", async () => {
  const { hooks } = await start(gatewayBuild);
  const child = { sessionKey: "private-child", sessionId: "private-incarnation", runId: "private-child-run" };
  const leaf = { sessionKey: "private-leaf", sessionId: "private-leaf-id", runId: "private-leaf-run" };
  const read = vi.fn(() => { throw new Error("unexpected content read"); });
  const begin = (who: typeof child) => hooks.agent({ ...who, stream: "lifecycle", seq: 1, data: { phase: "start" } });
  function spawn(from: typeof child, to: typeof child) {
    const event = { childSessionKey: to.sessionKey, runId: to.runId };
    const context = { ...from, sessionId: undefined, toolName: "sessions_spawn", toolCallId: "private-call" };
    const accepted = { ...context, get params() { return read(); },
      result: { details: { ...event, status: "accepted" }, get content() { return read(); } } };
    hooks.subagent_spawned(event, { ...event, requesterSessionKey: from.sessionKey });
    hooks.after_tool_call(accepted, context);
    hooks.after_tool_call(accepted, context);
  }
  begin(agent);
  spawn(agent, child);
  begin(child);
  begin(leaf);
  spawn(child, leaf);
  await waitFor(5);
  const rows = posts().map(p => JSON.parse(p.raw));
  const starts = rows.filter(r => r.kind === "started");
  const links = rows.filter(r => r.kind === "parent");
  expect(new Set(starts.map(r => r.session_id)).size).toBe(3);
  expect(links).toHaveLength(2);
  for (const link of links) {
    expect(starts).toContainEqual(expect.objectContaining({ session_id: link.parent_session_id, run_id: link.parent_run_id }));
    expect(starts).toContainEqual(expect.objectContaining({ session_id: link.session_id, run_id: link.run_id }));
    expect(link.session_id).not.toBe(link.parent_session_id);
  }
  expect(links.some(a => links.some(b => a.parent_run_id === b.run_id))).toBe(true);
  expect(read).not.toHaveBeenCalled();
  expect(JSON.stringify(requests)).not.toContain("private-");
});

it.each([all, ["messages"] as Capability[]].map(allowed => ({ allowed })))(
  "does not attribute a waiting reply or a separate settle run to the external prompt with $allowed", async ({ allowed }) => {
    const { hooks } = await start({ ...gatewayBuild, allowed });
    hooks.model_call_started(model, agent);
    hooks.transcript(committed);
    const ctx = { ...agent, toolName: "sessions_spawn", toolCallId: "private-call" };
    const details = { status: "accepted", runId: "child", childSessionKey: "private-child" };
    hooks.after_tool_call({ ...ctx, result: { details } }, ctx);
    hooks.transcript({ ...answer, message: { ...answer.message, content: "WAIT" } });
    hooks.transcript({ ...signed, messageId: "settled", runId: "requester-settle" });
    hooks.transcript({ ...committed, messageId: "next-input", message: { ...committed.message, idempotencyKey: "next:user" } });
    hooks.transcript({ ...signed, messageId: "next-output", runId: "next" });
    await vi.waitFor(() => expect(posts().some(p => p.raw === "Final reply")).toBe(true));
    expect(posts().filter(p => p.headers["x-kastra-reply-preflight"])).toHaveLength(1);
    expect(posts().filter(p => p.headers["x-kastra-reply-revision"]).map(p => p.raw)).toEqual(["Final reply"]);
    await waitFor(6);
  });

function delegation(hooks: Record<string, (...args: any[]) => any>) {
  function lifecycle(who: typeof agent, phase: string, extra = {}) {
    hooks.agent({ ...who, stream: "lifecycle", seq: phase === "start" ? 1 : 7, data: { phase, ...extra } });
  }
  function spawn(from: typeof agent, id: string) {
    const child = { ...agent, sessionKey: `private-session-${id}`, sessionId: `private-id-${id}`, runId: id };
    const details = { status: "accepted", runId: id, childSessionKey: child.sessionKey };
    const ctx = { ...from, toolName: "sessions_spawn", toolCallId: `call-${id}` };
    hooks.subagent_spawned(details, { requesterSessionKey: from.sessionKey });
    hooks.after_tool_call({ ...ctx, result: { details } }, ctx);
    lifecycle(child, "start");
    return child;
  }
  function settle(from: typeof agent, batch: string, source: string, suffix = ":yield-1") {
    const runId = `announce:requester-settle:${from.agentId}:${from.sessionKey}:${batch}${suffix}`;
    const wake = { ...from, runId };
    lifecycle(wake, "start");
    hooks.transcript({ target: from, messageId: `internal-${runId}`, message: {
      role: "user", display: false, idempotencyKey: `${runId}:user`,
      provenance: { kind: "inter_session", sourceTool: "subagent_settle", sourceSessionKey: source },
    } });
    return wake;
  }
  function final(who: typeof agent, id: string) {
    hooks.transcript({ target: who, runId: who.runId, messageId: id, message: { ...signed.message, __openclaw: { runId: who.runId } } });
  }
  lifecycle(agent, "start");
  hooks.transcript(committed);
  return { lifecycle, spawn, settle, final };
}

it("attributes the nested settlement to the original user while preserving the continuation's execution", async () => {
  const { hooks } = await start(gatewayBuild);
  const { lifecycle, spawn, settle, final } = delegation(hooks);
  const child = spawn(agent, "child");
  const leaf = spawn(child, "leaf");
  lifecycle(agent, "end", { yielded: true });
  lifecycle(child, "end", { yielded: true });
  lifecycle(leaf, "end");
  const resumed = settle(child, leaf.runId, leaf.sessionKey);
  final(resumed, "private-child-output");
  lifecycle(resumed, "end");
  await waitFor(12);
  const root = settle(agent, resumed.runId, child.sessionKey);
  final(root, "private-actual-output");
  lifecycle(root, "end");
  await waitFor(16);
  const uploads = posts().filter(p => p.headers["x-kastra-reply-revision"]);
  expect(uploads.map(p => p.raw)).toEqual(["Final reply"]);
  const meta = JSON.parse(Buffer.from(String(uploads[0].headers["x-kastra-reply-event"]), "base64url").toString());
  const rows = posts().filter(p => !p.headers["x-kastra-reply-revision"]).map(p => JSON.parse(p.raw));
  expect(rows.filter(row => row.kind === "user_message")).toEqual([expect.objectContaining({ run_id: meta.reply_to_run_id, session_id: meta.session_id })]);
  expect(meta.run_id).not.toBe(meta.reply_to_run_id);
  expect(rows).toContainEqual(expect.objectContaining({ kind: "completed", run_id: meta.run_id }));
  expect(JSON.stringify(requests)).not.toContain("private-");
});

it.each(["interleaved", "abort", "disputed child", "second input"])(
  "rechecks the original prompt and single-child announce during preflight: %s", async scenario => {
    const { hooks } = await start(gatewayBuild);
    const { lifecycle, spawn, final } = delegation(hooks);
    const child = spawn(agent, "private-child");
    final(agent, "waiting");
    lifecycle(agent, "end");
    lifecycle(child, "end");
    await waitFor(7);
    const wake = { ...agent, runId: `announce:v1:${child.sessionKey}:${child.runId}` };
    lifecycle(wake, "start");
    hooks.transcript({ target, messageId: "internal", message: {
      role: "user", idempotencyKey: `${wake.runId}:user`,
      provenance: { kind: "inter_session", sourceTool: "subagent_announce", sourceSessionKey: child.sessionKey },
    } });
    let release!: () => void;
    preflightGate = new Promise<void>(resolve => { release = resolve; });
    final(wake, "private-actual-output");
    await waitFor(9);
    const pre = posts().find(p => p.headers["x-kastra-reply-preflight"]);
    const original = posts().find(p => JSON.parse(p.raw).kind === "user_message");
    expect(JSON.parse(pre!.raw).reply_to_run_id).toBe(JSON.parse(original!.raw).run_id);
    if (scenario === "abort") lifecycle(wake, "end", { aborted: true });
    if (scenario === "disputed child") hooks.subagent_spawned({ runId: child.runId, childSessionKey: "another" }, { requesterSessionKey: sessionKey });
    if (scenario === "second input") hooks.transcript({ ...committed, messageId: "competing" });
    if (scenario === "interleaved") {
      lifecycle({ ...agent, runId: "other" }, "start");
      hooks.transcript({ ...committed, messageId: "other-input", message: { ...committed.message, idempotencyKey: "other:user" } });
    }
    release();
    await vi.waitFor(() => expect(posts().some(p => p.headers["x-kastra-reply-revision"] || (!p.headers["x-kastra-reply-preflight"] && p.raw === pre!.raw))).toBe(true));
    expect(posts().filter(p => p.headers["x-kastra-reply-revision"]).map(p => p.raw)).toEqual(scenario === "interleaved" ? ["Final reply"] : []);
  });

it("recognizes the host's shortened identity only for the complete long batch", async () => {
  const { hooks } = await start(gatewayBuild);
  const { lifecycle, spawn, settle, final } = delegation(hooks);
  const child = spawn(agent, "x".repeat(210));
  lifecycle(agent, "end", { yielded: true });
  lifecycle(child, "end");
  // 2026.11.6 preserves the wake suffix after the digest of the full identity.
  const batch = `${"x".repeat(116)}:d24cab6892d511b90d588627ffcf70ae2d358878fd39ebc3299b753735f84465`;
  final(settle(agent, batch.slice(0, -1) + "6", child.sessionKey), "disputed");
  final(settle(agent, batch, child.sessionKey), "actual");
  await waitFor(11);
  expect(posts().filter(p => p.headers["x-kastra-reply-revision"]).map(p => p.raw)).toEqual(["Final reply"]);
});

it.each(["exact", "wrong-source", "partial", "reversed", "pause", "cancelled", "reset", "missing-provenance", "unidentified sibling"])(
  "checks the entire sorted parallel batch and source before reading the final answer: %s", async scenario => {
    const { hooks } = await start(gatewayBuild);
    const { lifecycle, spawn, settle, final } = delegation(hooks);
    const b = spawn(agent, "b"), a = spawn(agent, "a");
    if (scenario === "unidentified sibling") {
      const ctx = { ...agent, toolName: "sessions_spawn", toolCallId: "third" };
      hooks.after_tool_call({ ...ctx, result: { details: { status: "accepted" } } }, ctx);
    }
    hooks.transcript({ ...answer, message: { ...answer.message, content: "WAIT" } });
    lifecycle(agent, "end");
    lifecycle(a, "end");
    lifecycle(b, "end");
    const batch = scenario === "partial" ? "a" : scenario === "reversed" ? "b,a" : "a,b";
    const from = scenario === "reset" ? { ...agent, sessionId: "replaced" } : agent;
    const wake = scenario === "missing-provenance" ? { ...agent, runId: `announce:requester-settle:${agent.agentId}:${sessionKey}:${batch}` }
      : settle(from, batch, scenario === "wrong-source" ? "other" : a.sessionKey, scenario === "pause" ? ":pause" : "");
    if (scenario === "missing-provenance") lifecycle(wake, "start");
    if (scenario === "cancelled") lifecycle(wake, "end", { aborted: true });
    final(wake, "private-actual-output");
    await waitFor(12 + Number(scenario === "exact" || scenario === "cancelled"));
    expect(posts().filter(p => p.headers["x-kastra-reply-revision"]).map(p => p.raw)).toEqual(scenario === "exact" ? ["Final reply"] : []);
    expect(JSON.stringify(requests)).not.toContain("WAIT");
  });

it("does not link partial, disputed or denied cross-session evidence", async () => {
  const { hooks } = await start(gatewayBuild);
  const ctx = { ...agent, toolName: "sessions_spawn", toolCallId: "private-call" };
  hooks.model_call_started(model, agent);
  get.body = JSON.stringify({ schema_version: 1, revision: 18, capabilities: ["parents"] });
  for (const id of ["wrong-key", "wrong-parent", "error", "missing", "conflict", "no-grant"]) {
    const child = { runId: id, childSessionKey: "private-" + id };
    const stamp = { runId: id, sessionKey: child.childSessionKey, sessionId: "private-id" };
    hooks.model_call_started(stamp, stamp);
    if (id === "conflict") hooks.model_call_started(stamp, { ...stamp, sessionId: "other" });
    if (id !== "missing") hooks.subagent_spawned(child, { requesterSessionKey: id === "wrong-parent" ? "other" : sessionKey });
    hooks.after_tool_call({ ...ctx, result: { details: { ...child, status: id === "error" ? "error" : "accepted",
      childSessionKey: id === "wrong-key" ? "other" : child.childSessionKey } } }, ctx);
  }
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0].method).toBe("GET");
  expect(posts()).toHaveLength(0);
});

it("joins duplicate runless Gateway inputs, unstamped tools and the committed final without prompt hooks", async () => {
  const { hooks } = await start(gatewayBuild);
  for (const name of ["message_received", "reply_dispatch", "llm_input"]) expect(hooks[name]).toBeUndefined();
  const read = vi.fn(() => { throw new Error("unexpected read"); });
  const input = { ...committed, message: { ...committed.message, get content() { return read(); } } };
  hooks.transcript(input);
  hooks.transcript(input);
  expect(hooks.model_call_started(model, agent)).toBeUndefined();
  hooks.transcript(input);
  for (const phase of ["start", "result"]) hooks.agent({ ...tool, sessionId: undefined, seq: phase === "start" ? 2 : 3,
    data: { phase, toolCallId: tool.data.toolCallId, get args() { return read(); }, get result() { return read(); } } });
  hooks.transcript({ ...signed, message: { ...signed.message, __openclaw: { runId } } });
  await waitFor(5);
  expect(read).not.toHaveBeenCalled();
  expect(requests).toHaveLength(9);
  const rows = posts().filter(p => p.raw !== "Final reply").map(p => JSON.parse(p.raw));
  expect(rows.map(r => r.kind).sort()).toEqual(["assistant_message", "tool_call", "tool_result", "user_message"]);
  for (const row of rows) {
    expect(row).toMatchObject({ run_id: rows[0].run_id, session_id: rows[0].session_id });
    expect(row.turn_id).toBeUndefined();
  }
  expect(rows.find(r => r.kind === "tool_call").call_id).toBe(rows.find(r => r.kind === "tool_result").call_id);
  expect(posts().filter(p => p.raw === "Final reply")).toHaveLength(1);
  expect(JSON.stringify(requests)).not.toContain("private-");
});

it("revokes a pending Gateway reply on abort without losing tool identity or suppressing the next run", async () => {
  const { hooks } = await start(gatewayBuild);
  const lifecycle = { ...target, runId, stream: "lifecycle" };
  let release!: () => void;
  preflightGate = new Promise<void>(resolve => { release = resolve; });
  hooks.model_call_started(model, agent);
  hooks.transcript(committed);
  hooks.transcript(answer);
  await waitFor(2);
  expect(posts()[1].headers["x-kastra-reply-preflight"]).toBe("1");
  hooks.agent({ ...lifecycle, seq: 2, sessionId: undefined, data: { phase: "end", aborted: true } });
  release();
  hooks.agent({ ...tool, seq: 3, sessionId: undefined, data: { ...tool.data, phase: "result" } });
  await waitFor(5);
  expect(JSON.stringify(requests)).not.toContain("private-");
  const rows = posts().map(p => JSON.parse(p.raw));
  expect(rows.map(r => r.kind).sort()).toEqual(["assistant_message", "assistant_message", "cancelled", "tool_result", "user_message"]);
  expect(rows.find(r => r.kind === "tool_result")).toMatchObject({ session_id: rows[0].session_id, run_id: rows[0].run_id });
  hooks.transcript({ ...committed, messageId: "retry-input", message: { ...committed.message, idempotencyKey: "retry:user" } });
  hooks.transcript({ ...signed, runId: "retry", messageId: "retry-output" });
  await waitFor(8);
  expect(posts()[7].raw).toBe("Final reply");
});

it("reports one cancellation per interrupted Gateway run even when teardown repeats it", async () => {
  const { hooks } = await start(gatewayBuild);
  const abort = { ...target, runId, stream: "lifecycle", data: { phase: "end", aborted: true } };
  hooks.agent({ ...abort, seq: 11 });
  hooks.agent({ ...abort, seq: 14 });
  hooks.agent({ ...abort, runId: "retry", seq: 11 });
  hooks.agent({ ...abort, sessionId: "rotated", seq: 11 });
  await waitFor(3);
  const rows = posts().map(p => JSON.parse(p.raw));
  expect(rows.every(r => r.kind === "cancelled" && r.sequence === 11)).toBe(true);
  expect(new Set(rows.map(r => r.run_id)).size).toBe(3);
});

it.each([gatewayBuild, inboundBuild, { finalReplies: true, userSource: undefined } as const])(
  "keeps late failed, cancelled and child replies metadata-only for $userSource", async build => {
    const { hooks } = await start({ ...build, allowed: ["messages"] });
    const read = vi.fn(() => "private-answer");
    for (const [i, data] of [{ phase: "error" }, { phase: "end", aborted: true }, { phase: "start", parentRunId: "lead" }].entries()) {
      const runId = `attempt-${i}`;
      const messageId = `input-${i}`;
      if (build.userSource === "gateway") {
        hooks.transcript({ ...committed, messageId, message: { ...committed.message, idempotencyKey: `${runId}:user` } });
      } else if (build.userSource === "inbound") {
        hooks.message_received({ ...inbound, runId, messageId }, transport);
        hooks.llm_input({ ...llm, runId }, { ...agent, runId });
      } else hooks.transcript({ ...user, runId, messageId });
      hooks.agent({ ...target, runId, stream: "lifecycle", seq: 2, data });
      hooks.transcript({ ...answer, runId, messageId: `output-${i}`, message: { ...answer.message, get content() { return read(); } } });
    }
    await waitFor(6);
    expect(read).not.toHaveBeenCalled();
    expect(posts().every(p => !p.headers["x-kastra-reply-preflight"])).toBe(true);
  });

it("keeps an untagged agent input unlinked while its lifecycle, tools and committed assistant share one run", async () => {
  const { hooks } = await start(gatewayBuild);
  const read = vi.fn(() => "private-answer");
  const input = { ...committed, message: { ...committed.message, provenance: undefined } };
  const lifecycle = { ...target, runId, stream: "lifecycle" };
  hooks.agent({ ...lifecycle, seq: 1, data: { phase: "start" } });
  hooks.transcript(input);
  hooks.transcript(input);
  hooks.agent({ ...tool, sessionId: undefined, seq: 2 });
  hooks.agent({ ...tool, sessionId: undefined, seq: 3, data: { ...tool.data, phase: "result" } });
  hooks.transcript({ ...answer, message: { ...answer.message, __openclaw: { runId }, get content() { return read(); } } });
  hooks.agent({ ...lifecycle, seq: 4, data: { phase: "end" } });
  await waitFor(6);
  expect(read).not.toHaveBeenCalled();
  const rows = posts().map(p => JSON.parse(p.raw));
  const owner = rows.find(r => r.kind === "started");
  expect(rows.map(r => r.kind).sort()).toEqual(["assistant_message", "completed", "started", "tool_call", "tool_result", "user_message"]);
  for (const row of rows) {
    expect(row.session_id).toBe(owner.session_id);
    expect(row.run_id).toBe(row.kind === "user_message" ? undefined : owner.run_id);
  }
  expect(rows.find(r => r.kind === "tool_call").call_id).toBe(rows.find(r => r.kind === "tool_result").call_id);
  expect(requests).toHaveLength(12);
});

it("matches only an independently witnessed Gateway run, including when the final supplies the first stamp", async () => {
  const { hooks } = await start(gatewayBuild);
  const read = vi.fn(() => "private-answer");
  hooks.transcript(committed);
  hooks.transcript({ ...answer, runId: "other", message: { ...answer.message, get content() { return read(); } } });
  await waitFor(1);
  expect(JSON.parse(posts()[0].raw).kind).toBe("assistant_message");
  expect(read).not.toHaveBeenCalled();
  hooks.transcript({ ...signed, messageId: "correct" });
  await waitFor(4);
  expect(JSON.parse(posts()[1].raw)).toMatchObject({ kind: "user_message", run_id: JSON.parse(posts()[2].raw).run_id });
  expect(posts()[3].raw).toBe("Final reply");
});

it.each([gatewayBuild, { finalReplies: true, userSource: undefined } as const])(
  "does not report inter-session tasks, system notifications or known spawns as user messages for $userSource", async build => {
  const { hooks } = await start(build);
  const read = vi.fn(() => "private-answer");
  const cases = [
    { kind: "inter_session" }, { kind: "internal_system" }, { kind: "external_user", sourceTool: "sessions_send" },
    { kind: "external_user", sourceRole: "subagent" }, { kind: "external_user" },
  ];
  for (const [i, provenance] of cases.entries()) {
    const runId = `internal-${i}`;
    if (i === cases.length - 1) hooks.subagent_spawned({ runId, childSessionKey: sessionKey }, { requesterSessionKey: "parent" });
    hooks.transcript({ ...committed, runId: build.userSource ? undefined : runId, messageId: `user-${i}`,
      message: { ...committed.message, idempotencyKey: `${runId}:user`, provenance } });
    hooks.transcript({ ...answer, runId, messageId: `answer-${i}`, message: { ...answer.message, get content() { return read(); } } });
  }
  await waitFor(cases.length);
  expect(posts().every(p => JSON.parse(p.raw).kind === "assistant_message")).toBe(true);
  expect(read).not.toHaveBeenCalled();
});

it("keeps unproven Gateway users and conflicting, steered or synthetic inputs metadata-only", async () => {
  const { hooks } = await start(gatewayBuild);
  const read = vi.fn(() => "private-answer");
  const cases = [
    { provenance: undefined },
    { provenance: { kind: "external_user", runId: "other" } }, { idempotencyKey: undefined }, { idempotencyKey: runId },
    { __openclaw: { idempotencyKey: "conflict" } }, { __openclaw: { steerTargetRunId: "target" } },
    { __openclaw: { beforeAgentRunBlocked: true } }, { __openclaw: { lateMedia: true } }, { display: false },
    { excludeFromContext: true }, { runtimeContextCarrier: true }, { runId: "other" }, { turnId: "one-sided" },
  ];
  for (const [i, patch] of cases.entries()) {
    const runId = `private-${i}`;
    const input = { ...committed, messageId: `user-${i}`, message: { ...committed.message, idempotencyKey: `${runId}:user`, ...patch } };
    hooks.transcript(input);
    hooks.transcript(input);
    hooks.transcript({ ...answer, runId, message: { ...answer.message, get content() { return read(); } } });
    if (i % 5 === 4) await waitFor(2 * (i + 1));
  }
  await waitFor(2 * cases.length);
  expect(read).not.toHaveBeenCalled();
  expect(requests).toHaveLength(4 * cases.length);
  expect(posts().every(p => !p.headers["x-kastra-reply-preflight"])).toBe(true);
});

it("revokes matched Gateway inputs on competing, redirected, or rotated evidence while the receipt is pending", async () => {
  const { hooks } = await start(gatewayBuild);
  let release!: () => void;
  userGate = new Promise<void>(resolve => { release = resolve; });
  for (const runId of ["competing", "steered", "rotated", "rekeyed"]) {
    const input = { ...committed, messageId: runId, message: { ...committed.message, idempotencyKey: `${runId}:user` } };
    hooks.model_call_started({ ...model, runId }, { ...agent, runId });
    hooks.transcript(input);
    hooks.transcript({ ...answer, runId });
    if (runId === "competing") hooks.transcript({ ...input, messageId: "second" });
    if (runId === "steered") hooks.transcript({ ...input, messageId: "steer", message: { ...committed.message, __openclaw: { steerTargetRunId: runId } } });
    if (runId === "rotated") hooks.model_call_started({ ...model, runId, sessionId: "new" }, { ...agent, runId, sessionId: "new" });
    if (runId === "rekeyed") hooks.transcript({ ...input, message: { ...input.message, idempotencyKey: "different:user" } });
  }
  release();
  await waitFor(10);
  expect(posts().every(p => !p.headers["x-kastra-reply-preflight"])).toBe(true);
  expect(JSON.stringify(requests)).not.toContain("private-");
});

it("uses lifecycle start ownership for tools, never session_start, conflicting model IDs or state from a prior service", async () => {
  const { hooks, service } = await start(gatewayBuild);
  const unstamped = { ...tool, sessionId: undefined, seq: 2 };
  hooks.agent({ ...agent, stream: "lifecycle", seq: 1, data: { phase: "start" } });
  hooks.session_start({ ...target, sessionId: "new" }, { ...target, sessionId: "new" });
  hooks.agent(unstamped);
  await waitFor(3);
  const rows = posts().map(p => JSON.parse(p.raw));
  const owner = rows.find(r => r.kind === "started");
  expect(rows.find(r => r.kind === "tool_call")).toMatchObject({ run_id: owner.run_id, session_id: owner.session_id });
  hooks.model_call_started(model, { ...agent, sessionId: "new" });
  hooks.agent(unstamped);
  hooks.agent({ ...unstamped, sessionKey: "other" });
  await waitFor(5);
  const isolated = posts().slice(3).map(p => JSON.parse(p.raw).session_id);
  expect(new Set([...isolated, owner.session_id]).size).toBe(3);
  hooks.model_call_started({ ...model, runId: "unused" }, { ...agent, runId: "unused" });
  hooks.transcript({ ...committed, message: { ...committed.message, idempotencyKey: "pending:user" } });
  service.stop();
  await service.start();
  hooks.agent({ ...unstamped, runId: "unused" });
  hooks.transcript({ ...answer, runId: "pending" });
  await waitFor(7);
  expect(posts().slice(5).map(p => JSON.parse(p.raw)).find(r => r.kind === "tool_call").session_id).not.toBe(owner.session_id);
  expect(JSON.stringify(requests)).not.toContain("private-");
});

it("suppresses duplicate runless user receipts only within an exact transcript incarnation and service", async () => {
  const { hooks, service } = await start({ finalReplies: true, config: { userSource: "gateway" } });
  for (const scope of [target, { ...target, sessionId: "new" }, { ...target, sessionKey: "other" }]) {
    for (let i = 0; i < 2; i++) hooks.transcript({ ...committed, target: scope });
  }
  hooks.transcript(answer);
  await waitFor(4);
  const rows = posts().map(p => JSON.parse(p.raw)).filter(r => r.kind === "user_message");
  expect(new Set(rows.map(r => r.message_id)).size).toBe(3);
  expect(rows.every(r => !r.run_id)).toBe(true);
  service.stop();
  await service.start();
  hooks.transcript(committed);
  await waitFor(5);
  expect(requests).toHaveLength(10);
  expect(JSON.stringify(requests)).not.toContain("private-");
});

it("joins SDK message_received and llm_input once, ignoring runless transcript duplicates without reading prompts", async () => {
  const { hooks } = await start(inboundBuild);
  const event = toPluginMessageReceivedEvent(inbound);
  const ctx = toPluginMessageContext(inbound);
  const read = vi.fn(() => { throw new Error("unexpected content read"); });
  Object.defineProperty(event, "content", { get: read });
  const input = { ...llm, get prompt() { return read(); }, get historyMessages() { return read(); } };
  expect(hooks.message_received(event, ctx)).toBeUndefined();
  hooks.transcript({ target, messageId: "transcript-id", message: { role: "user", get content() { return read(); } } });
  expect(hooks.llm_input(input, agent)).toBeUndefined();
  hooks.message_received(event, ctx);
  hooks.llm_input(input, agent);
  hooks.transcript(user);
  hooks.transcript(signed);
  await waitFor(3);
  expect(read).not.toHaveBeenCalled();
  expect(requests).toHaveLength(5);
  const [prompt, check, reply] = posts();
  const anchor = JSON.parse(prompt.raw);
  expect(anchor).toMatchObject({ kind: "user_message", message_id: expect.stringMatching(uuid), run_id: expect.stringMatching(uuid) });
  expect(JSON.parse(check.raw)).toMatchObject({ kind: "assistant_message", session_id: anchor.session_id, run_id: anchor.run_id });
  expect(reply.raw).toBe("Final reply");
  expect(JSON.stringify(requests)).not.toContain("private-");
});

it("uses explicit Gateway chat.send dispatch IDs when the installed inbound mapper omits runId, without claiming dispatch", async () => {
  const { hooks } = await start(inboundBuild);
  const ctx = { SessionKey: sessionKey, MessageSid: runId, Body: "private-prompt", CommandAuthorized: true };
  const canonical = deriveInboundMessageHookContext(ctx);
  expect(canonical.runId).toBeUndefined();
  hooks.message_received(toPluginMessageReceivedEvent(canonical), toPluginMessageContext(canonical));
  const dispatch = { sessionKey, runId, ctx: { ...ctx, get Body() { throw new Error("unexpected read"); } },
    inboundAudio: false, shouldRouteToOriginating: false, shouldSendToolSummaries: false, shouldSendFullToolDetails: false, sendPolicy: "allow" };
  expect(hooks.reply_dispatch(dispatch, { dispatchKind: "agent" })).toBeUndefined();
  hooks.llm_input(llm, agent);
  hooks.transcript(signed);
  await waitFor(3);
  expect(posts()[2].raw).toBe("Final reply");
  expect(JSON.stringify(requests)).not.toContain("private-");
});

it("rejects internal, batched, conflicting, tail and non-agent dispatches, and never infers runId from MessageSid", async () => {
  const { hooks } = await start(inboundBuild);
  const cases = [
    { input: { InternalTurnSource: "cron" } }, { input: { InputProvenance: { kind: "inter_session" } } },
    { input: { MessageSids: ["one", "two"] } }, { input: { SessionKey: "other" } }, { input: { MessageSid: undefined } },
    { event: { isTailDispatch: true } }, { event: { runId: undefined } }, { kind: "acp" },
  ];
  for (const [i, test] of cases.entries()) {
    const runId = `r${i}`;
    const ctx = { SessionKey: sessionKey, MessageSid: runId, ...test.input };
    hooks.reply_dispatch({ sessionKey, runId, ctx, ...test.event }, { dispatchKind: test.kind ?? "agent" });
    hooks.llm_input({ ...llm, runId }, { ...agent, runId });
    hooks.transcript({ ...answer, runId });
  }
  await waitFor(cases.length);
  expect(posts().every(p => JSON.parse(p.raw).kind === "assistant_message")).toBe(true);
  expect(JSON.stringify(requests)).not.toContain("private-");
});

it("pins concurrent inbound runs to their own llm_input incarnation despite reset and out-of-order callbacks", async () => {
  const { hooks } = await start(inboundBuild);
  const rotated = { ...target, sessionId: "private-rotated" };
  const next = { ...inbound, runId: "private-next" };
  hooks.message_received(toPluginMessageReceivedEvent(inbound), toPluginMessageContext(inbound));
  hooks.session_start(rotated, rotated);
  hooks.llm_input({ ...llm, runId: next.runId, sessionId: rotated.sessionId }, { ...rotated, runId: next.runId });
  hooks.message_received(toPluginMessageReceivedEvent(next), toPluginMessageContext(next));
  hooks.llm_input(llm, agent);
  await waitFor(3);
  const rows = posts().map(p => JSON.parse(p.raw));
  const ids = rows.filter(r => r.kind === "user_message").map(r => r.session_id);
  expect(new Set(ids).size).toBe(2);
  const current = rows.find(r => r.kind === "session").session_id;
  expect(ids).toContain(current);
  hooks.transcript({ ...answer, target: rotated });
  await waitFor(4);
  expect(JSON.parse(posts()[3].raw).session_id).toBe(current);
  hooks.transcript(signed);
  await waitFor(6);
  expect(JSON.parse(posts()[4].raw).session_id).toBe(ids.find(id => id !== current));
  expect(posts()[5].raw).toBe("Final reply");
  hooks.transcript({ ...signed, target: rotated, runId: next.runId });
  await waitFor(8);
  expect(JSON.parse(posts()[6].raw).session_id).toBe(current);
  expect(posts()[7].raw).toBe("Final reply");
});

it("does not bridge missing, synthetic, or conflicting input IDs, even when transcript and session callbacks are available", async () => {
  const { hooks } = await start(inboundBuild);
  const cases = [
    [{ messageId: undefined }, {}, {}, {}], [{ runId: undefined }, {}, {}, {}], [{ sessionKey: undefined }, {}, {}, {}],
    [{}, { messageId: "different" }, {}, {}], [{}, { runId: "other" }, {}, {}], [{}, { sessionKey: "other" }, {}, {}],
    [{}, {}, { sessionId: undefined }, {}], [{}, {}, { runId: undefined }, {}], [{}, {}, {}, { sessionKey: undefined }],
    [{}, {}, {}, { sessionKey: "different" }], [{}, {}, {}, { sessionId: "rotated" }], [{}, {}, {}, { trigger: "heartbeat" }],
    [{}, {}, {}, { runId: "different" }], [{}, {}, { runId: "unrelated" }, { runId: "unrelated" }],
  ];
  hooks.session_start(target, target);
  for (const [i, [left, ctx, right, modelCtx]] of cases.entries()) {
    const runId = `r${i}`;
    const source = { ...inbound, runId, messageId: `m${i}`, ...left };
    hooks.message_received(toPluginMessageReceivedEvent(source), { ...toPluginMessageContext(source), ...ctx });
    hooks.llm_input({ ...llm, runId, ...right }, { ...agent, runId, ...modelCtx });
    hooks.transcript({ ...user, runId: undefined });
    hooks.transcript({ ...answer, runId });
  }
  await waitFor(1 + cases.length);
  expect(posts().map(p => JSON.parse(p.raw).kind).sort()).toEqual([...Array(cases.length).fill("assistant_message"), "session"]);
  expect(JSON.stringify(requests)).not.toContain("private-");
});

it("revokes an already matched inbound anchor on competing users or a second incarnation before preflight", async () => {
  const { hooks } = await start(inboundBuild);
  let release!: () => void;
  userGate = new Promise<void>(resolve => { release = resolve; });
  for (const runId of ["competing", "rotated"]) {
    const source = { ...inbound, runId, messageId: `m-${runId}` };
    hooks.message_received(toPluginMessageReceivedEvent(source), toPluginMessageContext(source));
    hooks.llm_input({ ...llm, runId }, { ...agent, runId });
    hooks.transcript({ ...answer, runId });
    if (runId === "competing") {
      const other = { ...source, messageId: "second" };
      hooks.message_received(toPluginMessageReceivedEvent(other), toPluginMessageContext(other));
    } else {
      hooks.llm_input({ ...llm, runId, sessionId: "new" }, { ...agent, runId, sessionId: "new" });
    }
  }
  release();
  await waitFor(4);
  expect(posts().filter(p => JSON.parse(p.raw).kind === "user_message")).toHaveLength(2);
  expect(posts().every(p => !p.headers["x-kastra-reply-preflight"])).toBe(true);
  expect(JSON.stringify(requests)).not.toContain("private-");
});

it("keeps the inbound bridge build-only and drops incomplete joins across service restarts", async () => {
  for (const opts of [{ config: { userSource: "inbound" } }, { finalReplies: true }, { userSource: "inbound" },
    { ...inboundBuild, production: true }, { ...inboundBuild, allowed: ["tools"] }, { ...inboundBuild, runtime: "other" }] as const) {
    const { hooks } = await start(opts);
    for (const name of ["message_received", "llm_input", "reply_dispatch"]) expect(hooks[name]).toBeUndefined();
  }
  const { hooks, service } = await start(inboundBuild);
  hooks.message_received(toPluginMessageReceivedEvent(inbound), toPluginMessageContext(inbound));
  service.stop();
  await service.start();
  hooks.llm_input(llm, agent);
  hooks.transcript(answer);
  await waitFor(1);
  expect(JSON.parse(posts()[0].raw).kind).toBe("assistant_message");
});

it("waits for the user receipt and replaces the assistant POST with just its explicitly final visible UTF-8 text", async () => {
  const { hooks, api } = await start({ finalReplies: true });
  let release!: () => void;
  userGate = new Promise<void>(resolve => { release = resolve; });
  const content = [
    { type: "thinking", thinking: "private-thought" },
    { type: "text", text: "private-intermediate", textSignature: '{"v":1,"id":"c","phase":"commentary"}' },
    { type: "text", text: "private-legacy" },
    { type: "text", text: "  Hello 🌿\n", textSignature: '{"v":1,"id":"a","phase":"final_answer"}' },
  ];
  expect(hooks.transcript(user)).toBeUndefined();
  expect(hooks.transcript({ ...answer, message: { role: "assistant", stopReason: "stop", content } })).toBeUndefined();
  await vi.waitFor(() => expect(requests).toHaveLength(3));
  expect(posts()).toHaveLength(1);
  release();
  await waitFor(3);
  expect(requests).toHaveLength(5);
  for (const { headers, url, method } of requests) {
    expect(url).toBe("/prefix/api/v1/edge/devices/observations");
    expect(headers).toMatchObject({ authorization: "Bearer dh_fixture", "cache-control": "no-cache, no-store",
      "x-kastra-observation-binding": binding, "x-kastra-adapter": "openclaw", "x-kastra-adapter-version": `${version}+openclaw.${host}.${platform}` });
    if (method === "POST") expect(headers["x-kastra-observation-revision"]).toBe("17");
    else expect(Object.keys(headers).some(h => h.startsWith("x-kastra-reply-"))).toBe(false);
  }
  const [prompt, check, reply] = posts();
  const anchor = JSON.parse(prompt.raw);
  expect(anchor).toMatchObject({ kind: "user_message", run_id: expect.stringMatching(uuid) });
  expect(anchor.turn_id).toBeUndefined();
  expect(check.headers).toMatchObject({ "content-type": "application/json", "x-kastra-reply-preflight": "1" });
  expect(JSON.parse(check.raw)).toEqual({ schema_version: 1, kind: "assistant_message", session_id: anchor.session_id,
    run_id: anchor.run_id, occurrence_id: expect.stringMatching(uuid), message_id: expect.stringMatching(uuid) });
  expect(reply.headers).toMatchObject({ "content-type": "text/plain; charset=utf-8", "x-kastra-reply-revision": "29",
    "x-kastra-reply-event": Buffer.from(check.raw).toString("base64url") });
  expect(reply.headers["x-kastra-reply-preflight"]).toBeUndefined();
  expect(reply.raw).toBe("  Hello 🌿\n");
  expect(JSON.stringify(requests)).not.toContain("private-");
  expect(api.logger.warn).not.toHaveBeenCalled();
});

it("scopes native turn IDs on both messages, accepts the exact byte limit and does not retry a refused upload", async () => {
  const { hooks } = await start({ finalReplies: true });
  const turnId = "private-turn";
  hooks.transcript({ ...user, message: { ...user.message, turnId } });
  await waitFor(1);
  receipt = 409;
  const content = "🌿".repeat(65536);
  hooks.transcript({ ...answer, message: { ...answer.message, turnId, content } });
  await waitFor(3);
  const [prompt, check, reply] = posts();
  const anchor = JSON.parse(prompt.raw);
  expect(anchor.turn_id).toMatch(uuid);
  expect(JSON.parse(check.raw)).toMatchObject({ run_id: anchor.run_id, turn_id: anchor.turn_id });
  expect(reply.raw).toBe(content);
  expect(reply.headers["content-length"]).toBe(String(256 * 1024));
  expect(requests).toHaveLength(5);
});

it("does not infer from later users, competing users or replayed callbacks", async () => {
  const { hooks } = await start({ finalReplies: true });
  hooks.transcript({ ...answer, runId: "late" });
  hooks.transcript({ ...user, runId: "late" });
  hooks.transcript({ ...user, runId: "ambiguous" });
  hooks.transcript({ ...user, runId: "ambiguous", messageId: "other" });
  hooks.transcript({ ...answer, runId: "ambiguous" });
  await waitFor(5);
  expect(JSON.stringify(requests)).not.toContain("private-");
  hooks.transcript(user);
  hooks.transcript(answer);
  await waitFor(8);
  hooks.transcript(user);
  hooks.transcript(answer);
  await waitFor(10);
  expect(posts().filter(p => p.headers["x-kastra-reply-preflight"])).toHaveLength(1);
  expect(posts().filter(p => p.raw === "private-answer")).toHaveLength(1);
});

it("cancels a pending transcript reply when another user message claims the run", async () => {
  const { hooks } = await start({ finalReplies: true });
  let release!: () => void;
  userGate = new Promise<void>(resolve => { release = resolve; });
  hooks.transcript(user);
  hooks.transcript(answer);
  await waitFor(1);
  hooks.transcript({ ...user, messageId: "competing" });
  release();
  await waitFor(3);
  expect(posts().map(p => JSON.parse(p.raw).kind).sort()).toEqual(["assistant_message", "user_message", "user_message"]);
  expect(posts().some(p => p.headers["x-kastra-reply-preflight"])).toBe(false);
  expect(JSON.stringify(requests)).not.toContain("private-");
});

it("keeps metadata on missing, conflicting, synthetic or one-sided anchors without ever opening the reply", async () => {
  const { hooks } = await start({ finalReplies: true });
  const content = vi.fn(() => "private-answer");
  const turnId = "private-turn";
  const cases = [
    [{ runId: undefined }, {}], [{}, { runId: undefined }], [{}, { runId: "sibling" }],
    [{}, { target: { ...target, sessionId: "rotated" } }], [{}, { target: { ...target, sessionKey: "different" } }],
    [{ turnId }, {}], [{}, { turnId }], [{ turnId }, { turnId: "other" }], [{}, { turnId: "" }],
    [{ message: { role: "user", runtimeContextCarrier: true } }, {}], [{}, { messageId: user.messageId }],
    [{ message: { role: "user", provenance: { kind: "external_user" }, display: false } }, {}],
  ];
  for (const [i, [left, right]] of cases.entries()) {
    hooks.transcript({ ...user, runId: `r${i}`, ...left });
    hooks.transcript({ ...answer, runId: `r${i}`, ...right, message: { ...answer.message, get content() { return content(); } } });
    if (i % 5 === 4) await waitFor((i + 1) * 2);
  }
  await waitFor(cases.length * 2);
  expect(content).not.toHaveBeenCalled();
  expect(JSON.stringify(requests)).not.toContain("private-");
  expect(posts().every(p => !p.headers["x-kastra-reply-preflight"])).toBe(true);
});

it("never promotes streams, delivery, nonfinal, hidden, mixed tool, silent, or invalid replies", async () => {
  const { hooks } = await start({ finalReplies: true });
  hooks.transcript(user);
  hooks.agent({ ...tool, seq: 1, stream: "assistant", data: { phase: "final_answer", text: "private-delta" } });
  hooks.message_sent({ success: true, runId, messageId: answer.messageId, content: "private-delivery" }, transport);
  const block = { type: "text", text: "private-text" };
  const cases = [
    { phase: undefined }, { phase: "commentary" }, { stopReason: undefined }, { stopReason: "length" }, { stopReason: "error" },
    { stopReason: "toolUse" }, { stopReason: "aborted" }, { isReasoning: true }, { display: false }, { __openclaw: { runId: "other" } },
    { content: [block, { type: "toolCall" }] }, { content: [{ type: "thinking", thinking: "private-thought" }] },
    { content: [{ ...block, textSignature: "{" }] }, { content: [{ ...block, textSignature: '{"v":1,"phase":"commentary"}' }] },
    ...["  \n", "hi\0", "\ud800", "🌿".repeat(65536) + "x", "<think>private</think>answer", "<analysis>private</analysis>",
      "<tool_call>private</tool_call>", "NO_REPLY", "HEARTBEAT_OK", '{"action":"no_reply"}', "text heartbeat_ok"].map(content => ({ content })),
  ];
  for (const [i, patch] of cases.entries()) {
    hooks.transcript({ ...answer, messageId: `a${i}`, message: { ...answer.message, ...patch } });
    if (i % 10 === 9) await waitFor(i + 3);
  }
  await waitFor(cases.length + 2);
  expect(posts().every(p => p.headers["content-type"] === "application/json" && !p.headers["x-kastra-reply-preflight"])).toBe(true);
  expect(JSON.stringify(requests)).not.toContain("private-");
  hooks.transcript(answer);
  await waitFor(cases.length + 4);
  expect(posts().at(-1)?.raw).toBe("private-answer");
});

it("fails back to identical metadata on 204, redirect, malformed, cacheable or stalled preflight", async () => {
  const { hooks } = await start({ finalReplies: true });
  const bad = [{ status: 204 }, { status: 403 }, { status: 307 }, { status: 201 }, { cache: "public" },
    { body: "{" }, { body: "{}" }, { body: '{"policy_revision":4,"extra":0}' }, { body: '{"policy_revision":4,"policy_revision":5}' },
    { body: '{"policy_revision":4}' + " ".repeat(4096) }, { stall: true },
    ...["0", "-1", "false", "1.2", "1.0", "1e2", "9007199254740993", '"4"'].map(value => ({ body: `{"policy_revision":${value}}` }))];
  for (const [i, response] of bad.entries()) {
    preflight = response;
    hooks.transcript({ ...user, runId: `r${i}` });
    hooks.transcript({ ...answer, runId: `r${i}` });
    await waitFor(3 * (i + 1));
    const [, check, fallback] = posts().slice(-3);
    expect(check.headers["x-kastra-reply-preflight"]).toBe("1");
    expect(fallback.raw).toBe(check.raw);
    expect(fallback.headers).toMatchObject({ "content-type": "application/json", "x-kastra-observation-revision": "17" });
    expect(Object.keys(fallback.headers).some(h => h.startsWith("x-kastra-reply-"))).toBe(false);
  }
  expect(requests).toHaveLength(5 * bad.length);
  expect(JSON.stringify(requests)).not.toContain("private-");
});

it("requires separate build qualification and user acceptance, even with governMessages or plugin overrides", async () => {
  const ordinary = await start({ config: { finalReplies: true, governMessages: true } });
  ordinary.hooks.transcript(user);
  ordinary.hooks.transcript(answer);
  await waitFor(2);
  ordinary.service.stop();
  const { hooks } = await start({ finalReplies: true });
  receipt = 403;
  hooks.transcript(user);
  hooks.transcript(answer);
  await waitFor(4);
  expect(requests).toHaveLength(8);
  expect(posts().every(p => !p.headers["x-kastra-reply-preflight"])).toBe(true);
  expect(JSON.stringify(requests)).not.toContain("private-");
});

it("projects only native metadata and authenticates a fresh grant for each individual receipt", async () => {
  const { hooks, service, off } = await start();
  hooks.session_start(target, target);
  emitAgentEvent({ ...target, runId, stream: "lifecycle", data: { phase: "start", startedAt: 10, parentRunId: "private-parent" } });
  emitAgentEvent(tool);
  emitAgentEvent({ ...tool, data: { ...tool.data, phase: "result", result: "private-result" } });
  emitAgentEvent({ ...target, runId, stream: "lifecycle", data: { phase: "end" } });
  emitAgentEvent({ ...target, runId: "private-parent", stream: "lifecycle", data: { phase: "error", error: "private-error" } });
  emitAgentEvent({ sessionKey, runId: "private-other", stream: "lifecycle", data: { phase: "end", aborted: true } });
  hooks.transcript({ target, messageId: "private-user", message: { role: "user", content: "private-prompt" } });
  hooks.transcript({ target, runId, messageId: "private-reply", message: { role: "assistant", content: "private-response" } });
  hooks.message_sent({ success: true, runId, messageId: "private-reply", content: "private-delivery" }, transport);
  await waitFor(11);
  expect(requests).toHaveLength(22);
  for (const { method, url, headers, raw } of requests) {
    expect(url).toBe("/prefix/api/v1/edge/devices/observations");
    expect(headers).toMatchObject({ authorization: "Bearer dh_fixture", "cache-control": "no-cache, no-store",
      "x-kastra-observation-binding": binding, "x-kastra-adapter": "openclaw", "x-kastra-adapter-version": `${version}+openclaw.${host}.${platform}` });
    expect(JSON.stringify({ headers, raw })).not.toContain("private-");
    if (method === "GET") {
      expect(raw).toBe("");
      expect(headers["x-kastra-observation-revision"]).toBeUndefined();
    } else {
      expect(headers).toMatchObject({ "content-type": "application/json", "x-kastra-observation-revision": "17" });
      expect(raw.length).toBeLessThanOrEqual(1024);
      const { kind, schema_version, sequence, ...ids } = JSON.parse(raw);
      expect(schema_version).toBe(1);
      expect(ids).toMatchObject({ occurrence_id: expect.stringMatching(uuid), session_id: expect.stringMatching(uuid) });
      for (const [key, value] of Object.entries(ids)) {
        expect(["session_id", "occurrence_id", "run_id", "parent_run_id", "call_id", "message_id"]).toContain(key);
        expect(value).toMatch(uuid);
      }
      if (!["started", "completed", "failed", "cancelled"].includes(kind)) expect(sequence).toBeUndefined();
    }
  }
  const events = Object.fromEntries(posts().map(({ raw }) => { const event = JSON.parse(raw); return [event.kind, event]; }));
  expect(Object.keys(events).sort()).toEqual(["assistant_message", "cancelled", "completed", "delivery", "failed", "parent", "session", "started", "tool_call", "tool_result", "user_message"]);
  expect(events.started.sequence).toBe(1);
  expect(events.completed.sequence).toBe(4);
  expect(events.tool_call.call_id).toMatch(uuid);
  expect(events.tool_result.call_id).toBe(events.tool_call.call_id);
  expect(events.parent.parent_run_id).toBe(events.failed.run_id);
  for (const kind of ["tool_call", "tool_result", "completed", "parent", "assistant_message"]) {
    expect(events[kind].run_id).toBe(events.started.run_id);
    expect(events[kind].session_id).toBe(events.session.session_id);
  }
  expect(events.delivery.run_id).toBeUndefined();
  expect(events.user_message.run_id).toBeUndefined();
  expect(events.delivery.message_id).not.toBe(events.assistant_message.message_id);
  service.stop();
  expect(off).toHaveBeenCalledOnce();
});

it("never resolves a parent against another session incarnation or a run-only signal", async () => {
  const { hooks } = await start();
  const data = { phase: "start", parentRunId: "parent" };
  hooks.agent({ ...target, runId: "child", stream: "lifecycle", seq: 1, data });
  hooks.agent({ ...target, sessionId: undefined, runId: "child", stream: "lifecycle", seq: 1, data });
  hooks.agent({ ...target, sessionId: "rotated", runId: "parent", stream: "lifecycle", seq: 1, data: { phase: "end" } });
  await waitFor(4);
  const rows = posts().map(p => JSON.parse(p.raw));
  expect(rows.filter(row => row.kind === "parent")).toHaveLength(1);
  expect(rows.find(row => row.kind === "parent").parent_run_id).not.toBe(rows.find(row => row.kind === "completed").run_id);
});

it("scopes each session incarnation and its dependent IDs, even for late pre-reset signals", async () => {
  const { hooks } = await start();
  const run = "private-reset-run";
  async function incarnation(identity: typeof target) {
    const offset = posts().length;
    hooks.session_start(identity, identity);
    emitAgentEvent({ ...identity, runId: run, stream: "lifecycle", data: { phase: "start", startedAt: 1 } });
    emitAgentEvent({ ...tool, ...identity, runId: run });
    hooks.transcript({ target: identity, runId: run, messageId: "same-row", message: { role: "assistant" } });
    await waitFor(offset + 4);
    const rows = posts().slice(offset).map(p => JSON.parse(p.raw));
    const byKind = Object.fromEntries(rows.map(row => [row.kind, row]));
    for (const row of rows) expect(row.session_id).toBe(byKind.session.session_id);
    expect(byKind.assistant_message.run_id).toBe(byKind.started.run_id);
    expect(byKind.tool_call.run_id).toBe(byKind.started.run_id);
    return byKind;
  }
  const before = await incarnation(target);
  // Deliberately reuse all other IDs to exercise the reset boundary itself.
  const after = await incarnation({ ...target, sessionId: "private-rotated" });
  emitAgentEvent({ ...target, runId: run, stream: "lifecycle", data: { phase: "end" } });
  emitAgentEvent({ ...target, runId: run, stream: "tool", data: { ...tool.data, phase: "result" } });
  await waitFor(10);
  for (const { raw } of posts().slice(8)) {
    const late = JSON.parse(raw);
    expect(late.session_id).toBe(before.session.session_id);
    expect(late.run_id).toBe(before.started.run_id);
    if (late.kind === "tool_result") expect(late.call_id).toBe(before.tool_call.call_id);
  }
  const differentKey = await incarnation({ ...target, sessionKey: "agent:other:key" });
  for (const other of [after, differentKey]) {
    expect(other.session.session_id).not.toBe(before.session.session_id);
    expect(other.started.run_id).not.toBe(before.started.run_id);
    expect(other.tool_call.call_id).not.toBe(before.tool_call.call_id);
    expect(other.assistant_message.message_id).not.toBe(before.assistant_message.message_id);
    for (const kind of Object.keys(before)) expect(other[kind].occurrence_id).not.toBe(before[kind].occurrence_id);
  }
});

it("isolates missing session IDs by runtime run, and each successful transport delivery stands alone", async () => {
  const { hooks } = await start();
  const independent = { ...tool, sessionId: undefined, seq: 1 };
  hooks.session_start(target, target);
  hooks.agent({ ...tool, seq: 1 });
  hooks.agent(independent);
  hooks.agent({ ...independent, seq: 2, data: { ...tool.data, phase: "result" } });
  hooks.agent({ ...independent, stream: "lifecycle", data: { phase: "end" }, seq: 3 });
  hooks.agent({ ...independent, runId: "private-second-run" });
  hooks.message_sent({ success: true, messageId: "msg1", runId }, transport);
  hooks.message_sent({ success: true, messageId: "msg2", runId }, transport);
  hooks.message_sent({ success: true, messageId: "msg1" }, { ...transport, sessionKey: undefined });
  await waitFor(9);
  const rows = posts().map(p => JSON.parse(p.raw));
  const full = rows.find(r => r.kind === "session").session_id;
  const calls = rows.filter(r => r.kind === "tool_call");
  expect(new Set(calls.map(r => r.session_id)).size).toBe(3);
  expect(new Set(calls.map(r => r.run_id)).size).toBe(3);
  const result = rows.find(r => r.kind === "tool_result");
  expect(result.session_id).not.toBe(full);
  expect(calls.find(r => r.call_id === result.call_id).session_id).toBe(result.session_id);
  expect(rows.find(r => r.kind === "completed")).toMatchObject({ session_id: result.session_id, run_id: result.run_id });
  const deliveries = rows.filter(r => r.kind === "delivery");
  expect(new Set(deliveries.map(r => r.session_id)).size).toBe(2);
  expect(new Set(deliveries.map(r => r.occurrence_id)).size).toBe(2);
  for (const row of deliveries) {
    expect(row.run_id).toBeUndefined();
    expect(calls.map(c => c.session_id)).not.toContain(row.session_id);
  }
});

it("deduplicates stable identities and separates bindings, builds and concurrent runs", async () => {
  const { hooks, service } = await start();
  for (let i = 0; i < 2; i++) hooks.agent({ ...tool, seq: 1 });
  await waitFor(2);
  hooks.agent({ ...tool, runId: "another", seq: 2 });
  await waitFor(3);
  service.stop();
  config(`openclaw_observation_binding = "accccbff-d939-48ab-a338-397988d21aa4"`);
  await service.start();
  hooks.agent({ ...tool, seq: 1 });
  await waitFor(4);
  service.stop();
  config();
  const other = await start({ runtime: "2026.9.3", buildHost: "2026.9.3" });
  other.hooks.agent({ ...tool, seq: 1 });
  await waitFor(5);
  const [first, retry, sibling, rebound, upgraded] = posts().map(p => JSON.parse(p.raw));
  expect(retry).toEqual(first);
  expect(sibling.session_id).toBe(first.session_id);
  for (const key of ["occurrence_id", "run_id", "call_id"]) expect(sibling[key]).not.toBe(first[key]);
  for (const key of ["occurrence_id", "session_id", "run_id", "call_id"]) {
    expect(rebound[key]).not.toBe(first[key]);
    expect(upgraded[key]).not.toBe(first[key]);
  }
});

it("negotiates native receipts only on the exact candidate, never on the released v1 build", async () => {
  const manifest = createRequire(import.meta.url)("../package.json");
  const real = { platform: process.platform, arch: process.arch };
  const set = (platform: string, arch: string) => {
    Object.defineProperty(process, "platform", { value: platform });
    Object.defineProperty(process, "arch", { value: arch });
  };
  try {
    set("darwin", "arm64");
    const ctx = { ...exec, attemptId: undefined };
    // Older bindings cannot authorize the new build. Never retry as the old build.
    const stale = await start({ production: true, runtime: "2026.11.6" });
    const freshGrant = receiptGrant;
    get = receiptGrant = { status: 403 };
    stale.hooks.session_start(target, target);
    stale.hooks.after_tool_call({ ...ctx, error: "private-error" }, ctx);
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(requests.map(r => r.headers["x-kastra-observation-schema"] ?? "1").sort()).toEqual(["1", "2"]);
    for (const request of requests) {
      expect(request.method).toBe("GET");
      expect(request.headers["x-kastra-observation-binding"]).toBe(binding);
      expect(request.headers["x-kastra-adapter-version"]).toBe("0.4.3+openclaw.2026.11.6.darwin-arm64");
    }
    await stale.service.stop();
    requests.length = 0;
    get = {};
    receiptGrant = freshGrant;
    const freshBinding = "accccbff-d939-48ab-a338-397988d21aa4";
    config(`openclaw_observation_binding = "${freshBinding}"`);
    const candidate = await start({ production: true, runtime: "2026.11.6" });
    candidate.hooks.after_tool_call({ ...ctx, result: { details: { status: "completed", exitCode: 1 } } }, ctx);
    await waitFor(1);
    expect(JSON.parse(posts()[0].raw)).toMatchObject({ schema_version: 2, stage: "process", outcome: "failed" });
    expect(posts()[0].headers["x-kastra-adapter-version"]).toBe("0.4.3+openclaw.2026.11.6.darwin-arm64");
    candidate.hooks.model_call_started(model, agent);
    candidate.hooks.transcript(committed);
    await waitFor(2);
    candidate.hooks.transcript(signed);
    await waitFor(4);
    expect(JSON.parse(posts()[2].raw).kind).toBe("assistant_message");
    expect(requests.every(r => r.headers["x-kastra-observation-binding"] === freshBinding)).toBe(true);
    expect(posts()[2].headers["x-kastra-reply-preflight"]).toBe("1");
    expect(posts()[3].headers["x-kastra-reply-revision"]).toBe("29");
    expect(posts()[3].raw).toBe("Final reply");
    await candidate.service.stop();
    requests.length = 0;
    config();
    expect((await start({ production: true, runtime: "2026.11.7" })).service).toBeUndefined();
    expect((await start({ production: true, runtime: "2026.11.6", plugin: "0.4.2" })).service).toBeUndefined();
    expect((await start({ production: true, runtime: "2026.11.6", plugin: "0.4.1" })).service).toBeUndefined();
    manifest.version = "0.4.1";
    const legacy = await start({ production: true, runtime: "2026.11.6", plugin: "0.4.1" });
    expect(legacy.service).toBeDefined();
    legacy.hooks.after_tool_call({ ...exec, error: "private-error" }, exec);
    legacy.hooks.agent({ ...tool, seq: 1, data: { ...tool.data, attemptId: "ignored" } });
    await waitFor(1);
    expect(requests).toHaveLength(2);
    expect(JSON.parse(posts()[0].raw)).not.toHaveProperty("attempt_id");
    expect(posts()[0].headers["x-kastra-adapter-version"]).toBe("0.4.1+openclaw.2026.11.6.darwin-arm64");
    for (const opts of [{ runtime: "2026.11.7" }, { runtime: "2026.11.6", plugin: "0.4.0" }]) {
      expect((await start({ production: true, plugin: "0.4.1", ...opts })).service).toBeUndefined();
    }
    for (const [os, arch] of [["darwin", "x64"], ["linux", "arm64"], ["win32", "arm64"]]) {
      set(os, arch);
      expect((await start({ production: true, runtime: "2026.11.6", plugin: "0.4.1" })).service).toBeUndefined();
    }
  } finally {
    manifest.version = version;
    set(real.platform, real.arch);
  }
});

it("requires opt-in, exact qualification and a dedicated Edge binding; other hosts are unqualified", async () => {
  for (const opts of [{ production: true }, { config: { observeActivity: undefined, governMessages: true } },
    { config: { observeActivity: "true" } }, { plugin: version + "-dev" }, { runtime: host + "-dev" }, { platform: "other-arch" }, { allowed: [] }]) {
    const { hooks, service } = await start(opts);
    expect(Object.keys(hooks)).toEqual(["before_tool_call", "message_sending"]);
    expect(service).toBeUndefined();
  }
  expect((await start({ config: { apiBaseUrl: "https://other.invalid" } })).hooks.agent).toBeUndefined();
  expect((await start({ config: { deviceToken: "dh_different" } })).hooks.agent).toBeUndefined();
  for (const line of ["", `claude_observation_binding = "${binding}"`, "openclaw_observation_binding = 7",
    `openclaw_observation_binding = "${binding.toUpperCase()}"`, 'openclaw_observation_binding = "00000000-0000-0000-0000-000000000000"']) {
    config(line);
    const { hooks } = await start({ config: { openclaw_observation_binding: binding } });
    expect(hooks.agent).toBeUndefined();
  }
  config(undefined, "");
  expect((await start({ config: { deviceToken: "dh_plugin" } })).hooks.agent).toBeUndefined();
  expect(requests).toEqual([]);
});

it("drops observations on local binding removal and stops subscriptions and outstanding discovery on shutdown", async () => {
  const { hooks, service } = await start();
  const fetches = vi.spyOn(globalThis, "fetch");
  config("");
  hooks.agent({ ...tool, seq: 1 });
  await new Promise(resolve => setTimeout(resolve, 75));
  expect(fetches).not.toHaveBeenCalled();
  config();
  get = { stall: true };
  hooks.agent({ ...tool, seq: 2 });
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  service.stop();
  expect(fetches.mock.calls[0][1]!.signal!.aborted).toBe(true);
  hooks.agent({ ...tool, seq: 3 });
  expect(fetches).toHaveBeenCalledOnce();
});

it("marks an explicitly yielded run as waiting and leaves its continuation distinct", async () => {
  const { hooks } = await start(gatewayBuild);
  const lifecycle = { ...target, runId, stream: "lifecycle" };
  hooks.agent({ ...lifecycle, seq: 1, data: { phase: "start" } });
  hooks.agent({ ...lifecycle, seq: 12, data: { phase: "end", yielded: true, aborted: false } });
  hooks.agent({ ...lifecycle, runId: "continuation", seq: 1, data: { phase: "start" } });
  hooks.agent({ ...lifecycle, runId: "continuation", seq: 6, data: { phase: "end" } });
  await waitFor(4);
  const rows = posts().map(p => JSON.parse(p.raw));
  const waiting = rows.find(r => r.kind === "waiting");
  const completed = rows.find(r => r.kind === "completed");
  expect(waiting).toMatchObject({ sequence: 12, session_id: completed.session_id });
  expect(waiting.run_id).not.toBe(completed.run_id);
  expect(rows.filter(r => r.kind === "started").map(r => r.run_id).sort()).toEqual([waiting.run_id, completed.run_id].sort());
});

it("skips ambiguous, synthetic, partial and unqualified signals instead of inferring identity", async () => {
  const { hooks, service } = await start();
  for (const patch of [{ seq: 0 }, { sessionKey: undefined }, { sessionId: "bad id" }, { sessionId: "" },
    { runId: "bad id" }, { runId: undefined, sessionId: undefined }, { data: { phase: "start" } },
    { stream: "assistant" }, { data: { ...tool.data, phase: "update" } }, { stream: "lifecycle", data: { phase: "finishing" } },
    { stream: "lifecycle", data: { phase: "end", yielded: true, aborted: true } },
    { stream: "lifecycle", data: { phase: "end", yielded: "true" } }, { data: null }]) hooks.agent({ ...tool, seq: 1, ...patch });
  hooks.session_start(target, { ...target, sessionKey: "different" });
  hooks.session_start({ sessionKey }, { sessionKey });
  hooks.transcript({ target: { sessionKey }, runId, messageId: "row", message: { role: "user" } });
  hooks.transcript({ target, message: { role: "assistant", content: "private" } });
  hooks.transcript({ target, sessionId: "conflict", messageId: "private", message: { role: "user" } });
  hooks.message_sent({ success: false, messageId: "private" }, transport);
  hooks.message_sent({ success: true }, transport);
  hooks.message_sent({ success: true, messageId: "conflict" }, { ...transport, messageId: "private" });
  hooks.agent({ ...tool, seq: 1, stream: "lifecycle", data: { phase: "start", parentRunId: runId, requesterSessionKey: "other" } });
  await waitFor(1);
  service.stop();
  const limited = await start({ allowed: ["tools"] });
  expect(limited.hooks.message_sent).toBeUndefined();
  expect(limited.hooks.transcript).toBeUndefined();
  limited.hooks.agent({ ...tool, seq: 1, stream: "lifecycle", data: { phase: "start", parentRunId: "other" } });
  limited.hooks.agent({ ...tool, seq: 2 });
  await waitFor(2);
  expect(requests.map(r => r.method)).toEqual(["GET", "POST", "GET", "POST"]);
});

it("never reuses or widens a grant and treats refusals and unexpected successes as terminal", async () => {
  const { hooks } = await start();
  const emit = () => hooks.agent({ ...tool, seq: 1 });
  for (receipt of [204, 409, 403, 307, 200, 422]) {
    const count = posts().length;
    emit();
    await waitFor(count + 1);
  }
  const bad = [{ status: 403 }, { status: 307 }, { cache: "public" }, { body: "{}" }, { body: grant + " ".repeat(4096) },
    { body: grant.replace('"tools",', '') }, { body: grant.replace("messages", "tools") }, { body: grant.replace("messages", "unrecognized") },
    { body: grant.replace("17", "0") }, { body: grant.replace("17", "9007199254740993") },
    { body: grant.replace("17", '0,"revision":17') }, { body: grant.replace("17", '17,"other":1') }, { body: grant + "{}" }];
  for (get of bad) {
    const count = requests.length;
    emit();
    await vi.waitFor(() => expect(requests).toHaveLength(count + 1));
  }
  get = { body: grant.replace("17", "83") };
  emit();
  await waitFor(7);
  expect(requests).toHaveLength(14 + bad.length);
  expect(posts()[6].headers["x-kastra-observation-revision"]).toBe("83");
  expect(new Set(posts().map(p => p.raw)).size).toBe(1);
});

it("aborts stalled discovery independently of the tool and message gates", async () => {
  const { hooks, api } = await start();
  const fetches = vi.spyOn(globalThis, "fetch");
  get = { stall: true };
  expect(hooks.agent({ ...tool, seq: 1 })).toBeUndefined();
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  const signal = fetches.mock.calls[0][1]!.signal!;
  expect(await hooks.message_sending({ content: "example", to: "to" }, transport)).toBeUndefined();
  expect(await hooks.before_tool_call({ toolName: "exec", params: {} }, {})).toMatchObject({ block: true });
  Object.assign(api.pluginConfig, { governMessages: true });
  expect(await hooks.message_sending({ content: "example", to: "to" }, transport)).toMatchObject({ cancel: true });
  expect(signal.aborted).toBe(false);
  await vi.waitFor(() => expect(signal.aborted).toBe(true), { timeout: 2500 });
  expect(posts().map(p => p.url)).toEqual(["/prefix/v1/hooks/evaluate", "/prefix/v1/hooks/evaluate"]);
  expect(api.logger.warn).not.toHaveBeenCalled();
});
