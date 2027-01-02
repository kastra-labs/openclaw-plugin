// Offline contract probe, NOT provider, Gateway persistence or platform qualification.
// Fixture provider input, commit boundary and consent service. Do not manufacture
// a textSignature or a terminal run stamp in the test.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const host = resolve(process.argv[2]);
const plugin = resolve(process.argv[3]);
const version = JSON.parse(readFileSync(join(plugin, "package.json"))).version;
const runtime = JSON.parse(readFileSync(join(host, "package.json"))).version;
assert.equal(runtime, "2026.11.6");
const requireHost = createRequire(join(host, "package.json"));
// Direct import of the packed observer bypasses the plugin loader's SDK aliases.
const chunking = pathToFileURL(requireHost.resolve("openclaw/plugin-sdk/text-chunking")).href;
registerHooks({ resolve(specifier, context, next) {
  if (specifier === "openclaw/plugin-sdk/text-chunking") {
    return { url: chunking, shortCircuit: true };
  }
  return next(specifier, context);
} });
const { registerObservations } = await import(pathToFileURL(join(plugin, "dist/observations.js")));
async function internals(dir, prefix) {
  const files = readdirSync(dir).filter(file => file.startsWith(prefix) && file.endsWith(".mjs"));
  assert.equal(files.length, 1, `Review installed host adapter for ${prefix}`);
  const module = await import(pathToFileURL(join(dir, files[0])));
  return Object.fromEntries(Object.values(module).filter(v => typeof v === "function").map(fn => [fn.name, fn]));
}
const { processResponsesStream } = await internals(dirname(requireHost.resolve("@openclaw/ai")), "openai-responses-shared-");
const { emitSessionTranscriptUpdate, onSessionTranscriptUpdate, resolveTerminalAssistantTranscriptRunId,
  attachSessionTranscriptRunId } = await internals(join(host, "dist"), "transcript-events-");
const { onAgentEvent } = await import(pathToFileURL(join(host, "dist/plugin-sdk/agent-harness-runtime.js")));
const platform = `${process.platform}-${process.arch}`;
const target = { agentId: "main", sessionId: "fixture", sessionKey: "agent:main:fixture" };
const posts = [];
let allow;
globalThis.fetch = async (url, { method, headers, body }) => {
  assert.equal(url, "http://127.0.0.1:9876/api/v1/edge/devices/observations");
  const options = { headers: { "Cache-Control": "no-store" } };
  if (!method) return Response.json({ schema_version: 1, revision: 1, capabilities: ["messages"] }, options);
  posts.push({ headers, body });
  if (allow && headers["X-Kastra-Reply-Preflight"]) return Response.json({ policy_revision: 7 }, options);
  return new Response(null, { status: 204 });
};
async function waitForPosts(count) {
  const deadline = performance.now() + 2000;
  while (posts.length < count && performance.now() < deadline) await setImmediate();
  assert.equal(posts.length, count);
}
const dir = mkdtempSync(join(tmpdir(), "kastra-reply-events-"));
process.env.KASTRA_CONFIG = join(dir, "config.toml");
writeFileSync(process.env.KASTRA_CONFIG, `device_handle = "dh_fixture"
api_base_url = "http://127.0.0.1:9876"
openclaw_observation_binding = "fccccbff-d939-48ab-a338-397988d21aa4"
`);
let service;
try {
  registerObservations({ version, registrationMode: "full", pluginConfig: { observeActivity: true },
    runtime: { version: runtime, events: { onSessionTranscriptUpdate, onAgentEvent } },
    on() {}, registerService(s) { service = s; }, logger: { warn: console.warn },
  }, [{ plugin: version, host: runtime, platform, capabilities: ["messages"], userSource: "gateway", finalReplies: true }]);
  await service.start();
  for (const [runId, phase, grant] of [["unmarked", undefined, true], ["interim", "commentary", true],
    ["denied", "final_answer", false], ["approved", "final_answer", true]]) {
    posts.length = 0;
    allow = grant;
    const item = { id: `msg_${runId}`, type: "message", role: "assistant", status: "completed",
      ...(phase ? { phase } : {}), content: [{ type: "output_text", text: "Fixture reply", annotations: [] }] };
    const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const row = { role: "assistant", content: [], usage: { ...cost, cost: {} } };
    await processResponsesStream([{ type: "response.completed", response: { id: `resp_${runId}`, status: "completed", output: [item] } }],
      row, { push() {} }, { api: "openai-responses", provider: "openai", id: "fixture", cost });
    assert.equal(row.stopReason, "stop");
    assert.equal(JSON.parse(row.content[0].textSignature).phase, phase);
    const stamp = resolveTerminalAssistantTranscriptRunId(row, runId);
    assert.equal(stamp, runId);
    emitSessionTranscriptUpdate({ target, messageId: `user-${runId}`, message: { role: "user",
      idempotencyKey: `${runId}:user`, provenance: { kind: "external_user" } } });
    const update = { target, runId: stamp, messageId: `reply-${runId}`, message: attachSessionTranscriptRunId(row, stamp) };
    emitSessionTranscriptUpdate(update);
    emitSessionTranscriptUpdate(update);
    const final = phase === "final_answer";
    await waitForPosts(final ? 4 : 3);
    const checks = posts.filter(p => p.headers["X-Kastra-Reply-Preflight"]);
    const uploads = posts.filter(p => p.headers["X-Kastra-Reply-Revision"]);
    assert.equal(checks.length, final ? 1 : 0);
    assert.equal(uploads.length, final && grant ? 1 : 0);
    assert.equal(posts.filter(p => p.body.includes("Fixture reply")).length, uploads.length);
    if (uploads.length) {
      assert.equal(uploads[0].body, "Fixture reply");
      assert.equal(uploads[0].headers["X-Kastra-Reply-Event"], Buffer.from(checks[0].body).toString("base64url"));
    }
  }
  console.log(`PASS OpenClaw ${runtime}: offline Responses adapter + transcript bus, test-only reply qualification`);
} finally {
  service?.stop();
  rmSync(dir, { recursive: true, force: true });
}
