import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createObserver, type Capability } from "./observation-client.js";

const identity = { session: "private-key", sessionId: "private-id", run: "private-run" };
const tool = { ...identity, kind: "tool_call", call: "private-call" } as const;
const user = { ...identity, kind: "user_message", message: "private-input" } as const;
const answer = { ...identity, kind: "assistant_message", message: "private-output" } as const;
type Operation = "discover" | "preflight" | "text" | "metadata";
const requests: { op: Operation; body: string; revision?: string }[] = [];
const ops = () => requests.map(r => r.op);
const metadata = () => requests.filter(r => r.op === "metadata");
const warn = vi.fn();
let respond: (op: Operation) => number | "reset" | "stall" | undefined;
let server: ReturnType<typeof createServer>, dir: string, stop: AbortController;
let emit: ReturnType<typeof createObserver>, revision: number, capabilities: Capability[];

beforeEach(async () => {
  warn.mockClear();
  requests.length = 0;
  respond = () => undefined;
  revision = 17;
  capabilities = ["tools", "sessions", "parents", "lifecycle", "messages"];
  stop = new AbortController();
  server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const op = req.method === "GET" ? "discover" : req.headers["x-kastra-reply-preflight"] ? "preflight" :
      req.headers["x-kastra-reply-event"] ? "text" : "metadata";
    requests.push({ op, body, revision: req.headers["x-kastra-observation-revision"] as string | undefined });
    const fault = respond(op);
    if (fault === "reset") { res.destroy(); return; }
    if (fault === "stall") return;
    if (fault) { res.writeHead(fault, { Location: "/redirect" }); res.end(); return; }
    if (op === "discover" || op === "preflight") {
      res.writeHead(200, { "Cache-Control": "no-store" });
      res.end(JSON.stringify(op === "discover" ? { schema_version: 1, revision, capabilities } : { policy_revision: 3 }));
    } else { res.writeHead(204); res.end(); }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const binding = "fccccbff-d939-48ab-a338-397988d21aa4";
  dir = mkdtempSync(join(tmpdir(), "kastra-retry-"));
  vi.stubEnv("KASTRA_EDGE_CONFIG", undefined);
  vi.stubEnv("KASTRA_CONFIG", join(dir, "config.toml"));
  writeFileSync(join(dir, "config.toml"), `device_handle = "dh_fixture"\napi_base_url = "${base}"\nopenclaw_observation_binding = "${binding}"`);
  emit = createObserver({ base, binding, token: "dh_fixture" }, "test", capabilities, stop.signal, warn);
});

afterEach(async () => {
  stop.abort();
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it("rediscovers after a transient GET and a lost POST acknowledgement, with an identical occurrence", async () => {
  respond = op => requests.length === 1 ? 502 : op === "metadata" && metadata().length === 1 ? "reset" : undefined;
  expect(emit(tool)).toBeUndefined();
  await vi.waitFor(() => expect(metadata()).toHaveLength(2), { timeout: 2500 });
  expect(ops()).toEqual(["discover", "discover", "metadata", "discover", "metadata"]);
  expect(metadata()[1]).toEqual(metadata()[0]);
  expect(metadata()[1].revision).toBe("17");
  expect(JSON.stringify(requests)).not.toContain("private-");
  expect(warn).not.toHaveBeenCalled();
});

it("recovers after a stalled discovery without blocking the host", async () => {
  respond = () => requests.length === 1 ? "stall" : undefined;
  expect(emit(tool)).toBeUndefined();
  await vi.waitFor(() => expect(ops()).toEqual(["discover", "discover", "metadata"]), { timeout: 3000 });
});

it.each([204, 409, 422])("preserves ambiguity after a stored POST times out unless the duplicate is acknowledged (%i)", async status => {
  const stored = new Set<string>();
  respond = op => {
    if (op !== "metadata") return;
    const body = metadata().at(-1)!.body;
    if (stored.has(body)) return status;
    stored.add(body);
    return "stall";
  };
  emit(user, { valid: true });
  await vi.waitFor(() => expect(metadata()).toHaveLength(2), { timeout: 3000 });
  expect(metadata()[1]).toEqual(metadata()[0]);
  expect(stored.size).toBe(1);
  if (status === 204) {
    emit(answer, () => "private-answer");
    await vi.waitFor(() => expect(ops()).toContain("text"));
    expect(warn).not.toHaveBeenCalled();
  } else {
    await vi.waitFor(() => expect(warn.mock.calls).toEqual([[status === 409 ?
      "[kastra] Observation unconfirmed: cancelled." : "[kastra] Observation unconfirmed."]]));
    respond = () => undefined;
    const read = vi.fn(() => "private-answer");
    emit(answer, read);
    await vi.waitFor(() => expect(metadata()).toHaveLength(3));
    expect(read).not.toHaveBeenCalled();
  }
});

it.each(["revision", "capabilities"])("leaves an ambiguous receipt unconfirmed when rediscovery changes %s", async change => {
  respond = op => {
    if (op !== "metadata") return;
    if (change === "revision") revision++;
    else capabilities = ["parents"];
    return 503;
  };
  emit({ kind: "parent", ...identity, parent: "private-parent", caller: { session: "other", sessionId: "other" } });
  await vi.waitFor(() => expect(requests).toHaveLength(3));
  await delay(350);
  expect(ops()).toEqual(["discover", "metadata", "discover"]);
  expect(warn.mock.calls).toEqual([[change === "revision" ?
    "[kastra] Observation unconfirmed: cancelled." : "[kastra] Observation unconfirmed."]]);
});

it.each(["stop", "rebind", "refuse", "redirect"])("never retries after %s", async reason => {
  respond = op => op !== "metadata" ? undefined : reason === "refuse" ? 409 : reason === "redirect" ? 307 : 504;
  emit(tool);
  await vi.waitFor(() => expect(metadata()).toHaveLength(1));
  if (reason === "stop") stop.abort();
  if (reason === "rebind") writeFileSync(join(dir, "config.toml"), 'device_handle = "different"');
  await delay(400);
  expect(ops()).toEqual(["discover", "metadata"]);
  expect(warn.mock.calls).toEqual([[reason === "refuse" ? "[kastra] Observation rejected." :
    reason === "redirect" ? "[kastra] Observation unconfirmed." : "[kastra] Observation unconfirmed: cancelled."]]);
});

it("separates queued work from in-flight submissions on withdrawal", async () => {
  respond = op => op === "metadata" ? "stall" : undefined;
  for (let i = 0; i < 18; i++) emit({ ...tool, call: `private-${i}` });
  await vi.waitFor(() => expect(metadata()).toHaveLength(16));
  stop.abort();
  await vi.waitFor(() => expect(warn.mock.calls).toEqual([
    ["[kastra] Observation never sent: cancelled."], ["[kastra] Observation unconfirmed: cancelled."],
  ]));
  expect(ops()).toHaveLength(32);
});

it("bounds a tool burst, keeps reserved metadata and never reads a backlogged answer", async () => {
  const read = vi.fn(() => "private-answer");
  emit(user, { valid: true });
  for (let i = 0; i < 15; i++) emit({ ...tool, call: `early-${i}` });
  emit(answer, read);
  for (let i = 0; i < 300; i++) emit({ ...tool, call: `late-${i}` });
  emit({ ...identity, kind: "session" });
  emit({ ...identity, kind: "parent", parent: "private-parent" });
  emit({ ...identity, kind: "completed", sequence: 100 });
  emit({ ...user, run: "other", message: "other-input" });
  await vi.waitFor(() => expect(metadata()).toHaveLength(16 + 224 + 4), { timeout: 3500 });
  const rows = metadata().map(r => JSON.parse(r.body));
  expect(new Set(rows.map(r => r.occurrence_id)).size).toBe(rows.length);
  expect(rows.map(r => r.kind).filter(k => k !== "tool_call").sort()).toEqual([
    "assistant_message", "completed", "parent", "session", "user_message", "user_message",
  ]);
  expect(read).not.toHaveBeenCalled();
  expect(requests).toHaveLength(rows.length * 2);
  expect(JSON.stringify(requests)).not.toContain("private-");
  expect(warn.mock.calls).toEqual([["[kastra] Observation never sent: backlog full."]]);
});

it.each(["initial attempt", "backoff"])("allows one later final after recovery, not the answer from %s", async phase => {
  respond = op => op === "text" || (op === "metadata" && metadata().length === 1) ? 503 : undefined;
  const early = vi.fn(() => "early answer");
  const final = vi.fn(() => "later answer");
  emit(user, { valid: true });
  if (phase === "backoff") await vi.waitFor(() => expect(metadata()).toHaveLength(1));
  emit({ ...answer, message: "early" }, early);
  await vi.waitFor(() => expect(metadata()).toHaveLength(3));
  expect(metadata()[0]).toEqual(metadata()[2]);
  if (phase === "backoff") expect(early).not.toHaveBeenCalled();
  emit(answer, final);
  emit(answer, final);
  await vi.waitFor(() => expect(ops()).toContain("text"));
  await delay(400);
  expect(final).toHaveBeenCalledOnce();
  expect(requests.filter(r => r.op === "text").map(r => r.body)).toEqual(["later answer"]);
  expect(ops().filter(op => op === "preflight")).toHaveLength(1);
  expect(metadata()).toHaveLength(4);
});

it("retries only the metadata fallback, never the failed preflight", async () => {
  respond = op => op === "preflight" || (op === "metadata" && metadata().length === 2) ? 503 : undefined;
  emit(user, { valid: true });
  emit(answer, () => "private-answer");
  await vi.waitFor(() => expect(metadata()).toHaveLength(3));
  expect(ops().filter(op => op !== "discover")).toEqual(["metadata", "preflight", "metadata", "metadata"]);
  expect(ops().slice(-2)).toEqual(["discover", "metadata"]);
  expect(metadata()[1]).toEqual(metadata()[2]);
  expect(JSON.stringify(requests)).not.toContain("private-");
});

it("never retries text or its preflight after the server loses the acknowledgement", async () => {
  respond = op => op === "text" ? "reset" : undefined;
  emit(user, { valid: true });
  emit(answer, () => "private-answer");
  await vi.waitFor(() => expect(ops()).toContain("text"));
  await delay(400);
  expect(ops().sort()).toEqual(["discover", "discover", "metadata", "preflight", "text"]);
  expect(warn.mock.calls).toEqual([["[kastra] Observation unconfirmed."]]);
});

it.each(["discover", "metadata"])("bounds retries and reports %s exhaustion once without identifiers or transport details", async phase => {
  respond = op => op === phase ? 503 : undefined;
  emit(user, { valid: true });
  emit(answer, () => "private-answer");
  await vi.waitFor(() => expect(warn).toHaveBeenCalled(), { timeout: 4200 });
  await delay(100);
  expect(ops().filter(op => op === "discover")).toHaveLength(8);
  if (phase === "discover") {
    expect(ops()).toEqual(Array(8).fill("discover"));
    expect(warn.mock.calls).toEqual([["[kastra] Observation never sent: retry limit."]]);
  } else {
    expect(metadata()).toHaveLength(8);
    expect(new Set(metadata().map(r => r.body)).size).toBe(2);
    expect(warn.mock.calls).toEqual([["[kastra] Observation unconfirmed: retry limit."]]);
  }
});
