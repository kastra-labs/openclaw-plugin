import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { createObserver, readBinding, type Capability } from "./observation-client.js";
import { normalizeBaseUrl } from "./urls.js";

type Qualification = {
  plugin: string; host: string; platform: string; capabilities: readonly Capability[];
  finalReplies?: true; userSource?: "inbound" | "gateway";
  callIdIsAttempt?: true;
};
// Each row is a real build qualified end to end on that host and platform.
// SDK fixtures are not qualification. No config or hook can add rows.
const qualifiedBuilds: readonly Qualification[] = [
  { plugin: "0.4.1", host: "2026.11.6", platform: "darwin-arm64",
    capabilities: ["sessions", "parents", "lifecycle", "tools", "messages"], userSource: "gateway", finalReplies: true },
  // Never reuse 0.4.2's metadata-only enrollment for reply text.
  { plugin: "0.4.3", host: "2026.11.6", platform: "darwin-arm64",
    capabilities: ["sessions", "parents", "lifecycle", "tools", "messages", "tool_receipts"], userSource: "gateway", callIdIsAttempt: true, finalReplies: true },
];

function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[!-~]{1,512}$/.test(value);
}
function agreed(a: unknown, b: unknown) {
  if (a !== undefined && b !== undefined && a !== b) return;
  const value = a === undefined ? b : a;
  return identifier(value) ? value : undefined;
}

type Row = Record<string, unknown>;

// Use one identity convention per qualified host. A malformed or newly
// present attempt field must never fall back to a different join key.
function attemptId(native: boolean, call: string | undefined, a: unknown, b?: unknown) {
  if (!native) return agreed(a, b);
  return a === undefined && b === undefined ? call : undefined;
}

// Only the hook envelope identifies the invocation. In particular, a spawn
// result may contain the *child's* run and session, not the caller's.
function toolReceipt(emit: ReturnType<typeof createObserver>, runs: ReturnType<typeof runEvidence>, event: Row, ctx: Row, native: boolean) {
  const session = agreed(ctx.sessionKey, event.sessionKey);
  const sessionId = agreed(ctx.sessionId, event.sessionId);
  const run = agreed(ctx.runId, event.runId);
  const call = agreed(ctx.toolCallId, event.toolCallId);
  const attempt = attemptId(native, call, ctx.attemptId, event.attemptId);
  if (!session || !run || !call || !identifier(event.toolName) || ctx.toolName !== event.toolName ||
      (event.aborted !== undefined && event.aborted !== false) ||
      (!sessionId && (ctx.sessionId !== undefined || event.sessionId !== undefined)) ||
      !attempt ||
      (ctx.agentId !== undefined && event.agentId !== undefined && ctx.agentId !== event.agentId)) return;
  const incarnation = runs.receiptSession(run, session, sessionId);
  if (!incarnation) return;
  const identity = { kind: "tool_receipt", session, sessionId: incarnation, run, call, attempt } as const;
  const failed = (typeof event.error === "string" && event.error.length > 0) || event.isError === true;
  if (failed) emit({ ...identity, stage: "tool", outcome: "failed", reason: "tool_error" });
  const result = event.result as Row | undefined;
  if (!failed && result?.isError === true) emit({ ...identity, stage: "tool", outcome: "failed", reason: "tool_error" });

  // A returned envelope (even isError:false) is not success. OpenClaw exec
  // can report "completed" for a nonzero exit. Never parse output or errors.
  if (event.toolName !== "exec" || !result || typeof result !== "object" || Array.isArray(result)) return;
  const details = result.details as Row | undefined;
  if (!details || typeof details !== "object" || Array.isArray(details)) return;
  const { status, exitCode, exitReason, exitSignal, timedOut, noOutputTimedOut, failureKind } = details;
  if (status !== "completed" && status !== "failed") return;
  if ((timedOut !== undefined && typeof timedOut !== "boolean") ||
      (noOutputTimedOut !== undefined && typeof noOutputTimedOut !== "boolean") ||
      (exitSignal != null && !(typeof exitSignal === "string" && /^SIG[A-Z0-9]+$/.test(exitSignal)) &&
        !(typeof exitSignal === "number" && Number.isSafeInteger(exitSignal) && exitSignal > 0 && exitSignal <= 127))) return;
  // A timeout may terminate via a signal. It is not a second interruption
  // or a normal numeric exit. Reject conflicting supervisor classifications.
  if (timedOut === true || noOutputTimedOut === true) {
    const kind = exitReason ?? failureKind;
    if (status !== "failed" || exitCode != null || timedOut === false ||
        (kind !== undefined && kind !== "overall-timeout" && kind !== "no-output-timeout") ||
        (exitReason !== undefined && exitReason !== kind) || (failureKind !== undefined && failureKind !== kind) ||
        (kind === "overall-timeout" && noOutputTimedOut) || (kind === "no-output-timeout" && noOutputTimedOut === false)) return;
    emit({ ...identity, stage: "process", outcome: "timed_out", reason: "timeout" });
    return;
  }
  if (status === "failed" && (exitReason === "signal" || exitReason === "manual-cancel") && exitCode == null) {
    if (failureKind !== undefined && failureKind !== "signal" && failureKind !== "aborted") return;
    emit({ ...identity, stage: "process", outcome: "interrupted", reason: "process_exit" });
    return;
  }
  if (exitSignal != null || (exitReason !== undefined && exitReason !== "exit") ||
      typeof exitCode !== "number" || !Number.isSafeInteger(exitCode) || exitCode < 0 || exitCode > 255) return;
  if (failureKind !== undefined && !(status === "failed" &&
      ((exitCode === 126 && failureKind === "shell-not-executable") || (exitCode === 127 && failureKind === "shell-command-not-found")))) return;
  if (exitCode === 0 && (status !== "completed" || event.error !== undefined || (event.isError !== undefined && event.isError !== false) ||
      (result.isError !== undefined && result.isError !== false))) return;
  emit({ ...identity, stage: "process", outcome: exitCode === 0 ? "succeeded" : "failed", reason: "process_exit" });
}

// OpenClaw stores inter-agent work and system notifications under role=user.
function internalInput(provenance: Row | undefined) {
  return provenance !== undefined && (provenance?.kind !== "external_user" || provenance.sourceTool !== undefined ||
    provenance.sourceRole !== undefined || provenance.jobId !== undefined || provenance.sourceSessionKey !== undefined ||
    provenance.originSessionId !== undefined);
}

// OpenClaw 2026.11.6 shortens long announce keys, preserving the wake suffix.
// All accepted identities are ASCII. Compare the full key, never just a prefix.
function announceKey(base: string, suffix: string) {
  const full = base + suffix;
  if (full.length <= 256) return full;
  const digest = createHash("sha256").update(full).digest("hex");
  return `${base.slice(0, 256 - digest.length - 1 - suffix.length)}:${digest}${suffix}`;
}

// The Gateway persists buildRunUserTurnIdempotencyKey(runId) on both
// chat.send and agent inputs. Other producers also use :user with unrelated
// logical IDs. Never parse a run out of it: compare against a separately
// witnessed, session-stamped run. Keep only IDs and revocable links.
function runEvidence(emit: ReturnType<typeof createObserver>) {
  type Scope = { session: string; sessionId: string };
  type Input = Scope & { message: string; turn?: string };
  type Owner = Scope & { run: string };
  type Entry = { owner?: Owner; ambiguous?: boolean; input?: Input; sent?: boolean; valid: boolean;
    childKey?: string; requester?: string; caller?: Owner; linked?: boolean;
    delegated?: boolean; incomplete?: boolean; started?: boolean; ended?: boolean; yielded?: boolean; aborted?: boolean;
    settle?: { source: string; agent: string; message: string; tool: string } };
  const runs = new Map<string, Entry>();
  function entry(key: string) {
    let value = runs.get(key);
    if (!value) {
      if (runs.size >= 256) {
        const oldest = runs.keys().next().value!;
        const evicted = runs.get(oldest)!;
        evicted.valid = false;
        // Dropping a sibling must not turn a partial batch into a full one.
        const parent = evicted.caller && runs.get(`${evicted.caller.run}:user`);
        if (parent) parent.incomplete = true;
        runs.delete(oldest);
      }
      value = { valid: true };
      runs.set(key, value);
    }
    return value;
  }
  function matches(a: Scope, b: Scope) {
    return a.session === b.session && a.sessionId === b.sessionId;
  }
  function pair(value: Entry) {
    const { input, owner } = value;
    if (!input || !owner || value.sent || value.childKey) return;
    if (!matches(input, owner)) value.valid = false;
    value.sent = true;
    emit({ kind: "user_message", ...input, runlessInput: true, run: value.valid ? owner.run : undefined }, value.valid ? value : undefined);
  }
  function invalidate(run: unknown) {
    if (!identifier(run)) return;
    const value = entry(`${run}:user`);
    value.ambiguous = true;
    value.valid = false;
  }
  function link(value: Entry) {
    const { owner, caller, requester } = value;
    if (!owner || !caller || !requester || value.ambiguous || value.linked ||
        owner.session !== value.childKey || requester !== caller.session || owner.session === caller.session ||
        owner.run === caller.run || runs.get(`${caller.run}:user`)?.ambiguous) return;
    value.linked = true;
    emit({ kind: "parent", ...owner, parent: caller.run, caller });
  }
  // OpenClaw 2026.11.6 buildRequesterSettleWakeIdentity includes the sorted
  // child batch, not the original requester run. Rebuild the entire key from
  // independent spawn receipts. Never guess a parent from session or timing.
  function settlement(parent: Entry, depth = 0): Entry | undefined {
    const owner = parent.owner;
    if (!owner || parent.ambiguous || parent.incomplete || !parent.delegated || !parent.started || !parent.ended || depth >= 16) return;
    const children = [...runs.values()].filter(child => child.caller?.run === owner.run);
    if (!children.length) return;
    const ids: string[] = [];
    for (const child of children) {
      if (!child.linked || child.ambiguous || !child.started || !child.ended || !child.owner ||
          !matches(child.caller!, owner) || /[:,]/.test(child.owner.run)) return;
      // A nested batch names the child's *continuation*, not its spawn.
      const last = child.delegated ? settlement(child, depth + 1) : child;
      if (!last?.ended || !last.owner) return;
      ids.push(last.owner.run);
    }
    const batch = ids.sort().join(",");
    let result: Entry | undefined;
    for (const wake of runs.values()) {
      if (!wake.settle || !wake.valid || !wake.started || wake.input || wake.delegated || wake.childKey ||
          !wake.owner || !matches(wake.owner, owner) || !children.some(child => child.childKey === wake.settle!.source)) continue;
      const id = wake.owner.run;
      if (wake.settle.tool === "subagent_announce") {
        if (parent.yielded || ids.length !== 1 || id !== announceKey(`announce:v1:${wake.settle.source}:${batch}`, "")) continue;
      } else {
        const suffix = /(?::yield-[1-9]\d{0,14})?(?::retry-[1-9]\d{0,14})?$/.exec(id)![0];
        const base = `announce:requester-settle:${wake.settle.agent}:${owner.session}:${batch}`;
        if (id !== announceKey(base, suffix)) continue;
      }
      if (result) return;
      result = wake;
    }
    return result;
  }
  return {
    invalidate,
    continuation(owner: Owner, agent: unknown) {
      const wake = runs.get(`${owner.run}:user`);
      if (!wake?.settle || wake.settle.agent !== agent) return;
      for (const root of runs.values()) {
        if (!root.valid || !root.sent || !root.input || root.input.turn || !root.owner || !matches(root.input, owner)) continue;
        if (settlement(root) === wake) return { run: root.owner.run, valid: () => root.valid && settlement(root) === wake };
      }
    },
    spawn(run: string, childKey: string, requester: string, caller?: Owner) {
      const value = entry(`${run}:user`);
      value.valid = false; // A child task is not an external prompt.
      if ((value.childKey && value.childKey !== childKey) || (value.requester && value.requester !== requester) ||
          (caller && value.caller && (!matches(caller, value.caller) || caller.run !== value.caller.run))) {
        const parent = caller && runs.get(`${caller.run}:user`);
        if (parent) parent.incomplete = true;
        return invalidate(run);
      }
      value.childKey = childKey;
      if (caller) value.caller = caller;
      else value.requester = requester;
      link(value);
    },
    replyLink(run: string) {
      return entry(`${run}:user`);
    },
    stamp(run: string, session: string, sessionId: string) {
      const value = entry(`${run}:user`);
      const owner = { run, session, sessionId };
      if (value.owner && !matches(value.owner, owner)) invalidate(run);
      value.owner ??= owner;
      link(value);
      pair(value);
    },
    // Never mutate v1 links from a receipt-only hook. A missing incarnation
    // can only be supplied by this exact run, not a session's latest stamp.
    receiptSession(run: string, session: string, sessionId?: string) {
      const value = runs.get(`${run}:user`);
      const owner = value?.owner;
      if (value?.aborted || value?.ambiguous || (owner && (owner.session !== session || (sessionId && owner.sessionId !== sessionId)))) return;
      return sessionId ?? owner?.sessionId;
    },
    tool(run: string, session: string, sessionId?: string) {
      const value = runs.get(`${run}:user`);
      const owner = value?.owner;
      if (!owner || value.ambiguous) return sessionId;
      if (owner.session !== session || (sessionId && owner.sessionId !== sessionId)) {
        invalidate(run);
        return sessionId;
      }
      return owner.sessionId;
    },
    user(input: Input, row: Row, native: Row | undefined, eligible: boolean, agent: unknown) {
      const key = agreed(row.idempotencyKey, native?.idempotencyKey);
      const provenance = row.provenance as Row | undefined;
      // Steering adds a second input to the target, not a new root turn.
      if (identifier(native?.steerTargetRunId)) entry(`${native.steerTargetRunId}:user`).valid = false;
      if (!key) {
        for (const candidate of [row.idempotencyKey, native?.idempotencyKey]) {
          if (identifier(candidate) && candidate.endsWith(":user")) entry(candidate).valid = false;
        }
      }
      const value = key?.endsWith(":user") && key.length > 5 ? entry(key) : undefined;
      for (const other of runs.values()) {
        if (other !== value && other.input && matches(other.input, input) && other.input.message === input.message) {
          other.valid = false;
          if (value) value.valid = false;
          return;
        }
      }
      if (value && provenance?.kind === "inter_session" &&
          (provenance.sourceTool === "subagent_settle" || provenance.sourceTool === "subagent_announce")) {
        const { sourceSessionKey: source, sourceTool: tool } = provenance;
        if (!value.started || !value.owner || !matches(value.owner, input) || !identifier(source) || !identifier(agent) || input.turn ||
            row.runId !== undefined || native?.runId !== undefined || provenance.runId !== undefined || native?.steerTargetRunId !== undefined ||
            value.input || value.childKey || (value.settle && (value.settle.message !== input.message ||
              value.settle.agent !== agent || value.settle.source !== source || value.settle.tool !== tool))) value.valid = false;
        else value.settle = { source, agent, message: input.message, tool };
        return;
      }
      if (value?.childKey || internalInput(provenance)) {
        if (value) value.valid = false;
        return;
      }
      if (value) {
        if (!eligible || value.settle || provenance?.kind !== "external_user" || row.runId !== undefined || native?.runId !== undefined ||
            row.excludeFromContext || native?.steerTargetRunId !== undefined || native?.beforeAgentRunBlocked !== undefined ||
            native?.lateMedia || native?.contextFreeCommand || native?.pluginSteering ||
            (provenance.runId !== undefined && (!identifier(provenance.runId) || key !== `${provenance.runId}:user`))) value.valid = false;
        if (value.input) {
          if (matches(value.input, input) && value.input.message === input.message) {
            if (value.input.turn !== input.turn) value.valid = false;
            return;
          }
          value.valid = false;
        } else {
          value.input = input;
          if (value.valid) return pair(value);
          value.sent = true;
        }
      }
      emit({ kind: "user_message", ...input });
    },
  };
}

// A native run ID is unique across retries. Accept the two halves in either
// order, but never resolve a session key against the latest session_start.
function inboundUsers(emit: ReturnType<typeof createObserver>) {
  type Entry = { session?: string; sessionId?: string; message?: string; turn?: string; sent?: boolean; link: { valid: boolean } };
  const runs = new Map<string, Entry>();
  return (run: unknown, session?: string, fact?: { message: string; turn?: string } | { sessionId: string }) => {
    if (!identifier(run)) return;
    let entry = runs.get(run);
    if (!entry) {
      if (runs.size >= 256) {
        const oldest = runs.keys().next().value!;
        runs.get(oldest)!.link.valid = false;
        runs.delete(oldest);
      }
      entry = { session, link: { valid: true } };
      runs.set(run, entry);
    }
    if (!entry.link.valid) return;
    if (!session || session !== entry.session || !fact ||
        ("sessionId" in fact && entry.sessionId && entry.sessionId !== fact.sessionId) ||
        ("message" in fact && entry.message && (entry.message !== fact.message || entry.turn !== fact.turn))) {
      entry.link.valid = false;
      return;
    }
    Object.assign(entry, fact);
    const { sessionId, message, turn } = entry;
    if (!sessionId || !message || entry.sent) return;
    for (const other of runs.values()) {
      if (other !== entry && other.session === session && other.sessionId === sessionId && other.message === message) {
        other.link.valid = entry.link.valid = false;
        return;
      }
    }
    entry.sent = true;
    emit({ kind: "user_message", session, sessionId, message, run, turn, inbound: true }, entry.link);
  };
}

// Only the inline, committed update. A stop, a run ID, or the last text in
// an array is not a final-answer marker. Never walk a history or load a file.
async function finalAnswerReader() {
  const { sanitizeAssistantVisibleText } = await import("openclaw/plugin-sdk/text-chunking");
  return (row: Row) => {
    if (row.stopReason !== "stop" || row.errorMessage !== undefined || row.isReasoning || row.reasoning === true || row.isError ||
        row.toolCalls !== undefined || row.tool_calls !== undefined || (row.phase !== undefined && row.phase !== "final_answer")) return;
    const content = row.content;
    let text: string;
    if (typeof content === "string" && row.phase === "final_answer") {
      text = content;
    } else if (Array.isArray(content)) {
      const parts: string[] = [];
      const phased = content.some(block => block?.type === "text" && block.textSignature !== undefined);
      let bytes = 0;
      for (const block of content) {
        if (block?.type === "thinking") continue;
        // Reject the entire row on a tool call or any unknown block type.
        if (block?.type !== "text" || block.isReasoning || block.reasoning || block.hidden || block.display === false || block.visible === false) return;
        if (phased) {
          if (block.textSignature === undefined) continue;
          if (typeof block.textSignature !== "string" || block.textSignature.length > 4096) return;
          const signature = JSON.parse(block.textSignature);
          if (signature?.v !== 1 || JSON.stringify(signature) !== block.textSignature.replace(/[ \t\r\n]/g, "")) return;
          if (signature.phase !== "final_answer") continue;
        } else if (row.phase !== "final_answer") return;
        if (block.phase !== undefined && block.phase !== "final_answer") return;
        const part = block.text;
        if (typeof part !== "string") return;
        bytes += Buffer.byteLength(part) + (parts.length ? 1 : 0);
        if (bytes > 256 * 1024) return;
        parts.push(part);
      }
      text = parts.join("\n");
    } else return;
    // Fail closed rather than upload a rewritten, partial, or silent reply.
    // 2026.11.6 removed isSilentReplyPayloadText. Reject control tokens
    // anywhere, including wrapped or mixed content, on both SDK versions.
    if (Buffer.byteLength(text) > 256 * 1024 || !text.trim() || text.includes("\0") || /[\uD800-\uDFFF]/u.test(text) ||
        /<\/?(?:analysis|think(?:ing)?|reasoning|tool[_-]?calls?|function[_-]?calls?)\b|^\s*(?:Reasoning:|Thinking:)|\[\[reply_to/i.test(text) ||
        /NO_REPLY|HEARTBEAT_OK/i.test(text) || sanitizeAssistantVisibleText(text) !== text.trim()) return;
    return text;
  };
}

// Observation callbacks never return promises, decisions, or modified data.
function isolated<T extends unknown[]>(handle: (...args: T) => void) {
  return (...args: T) => { try { handle(...args); } catch { /* Drop malformed host signals. */ } };
}

export function registerObservations(api: OpenClawPluginApi, builds = qualifiedBuilds) {
  if (api.pluginConfig?.observeActivity !== true || api.registrationMode !== "full") return;
  const plugin = createRequire(import.meta.url)("../package.json").version;
  const host = api.runtime.version;
  const platform = `${process.platform}-${process.arch}`;
  const build = builds.find(row => row.plugin === plugin && row.host === host && row.platform === platform);
  if (!build?.capabilities.length || api.version !== plugin) return;
  const version = `${plugin}+openclaw.${host}.${platform}`;
  if (!/^[A-Za-z0-9][A-Za-z0-9_.+-]{0,63}$/.test(version)) return;
  const allowed = build.capabilities;
  const useInbound = build.finalReplies === true && build.userSource === "inbound" && allowed.includes("messages");
  const useGateway = build.userSource === "gateway" && allowed.includes("messages");
  const useSpawns = allowed.includes("sessions") && allowed.includes("parents");
  const trackSpawns = useSpawns || (build.finalReplies && allowed.includes("messages"));
  const useReceipts = allowed.includes("tool_receipts") && allowed.includes("tools") && allowed.includes("sessions");
  const native = build.callIdIsAttempt === true;
  let evidence: ReturnType<typeof runEvidence> | undefined;
  let inbound: ReturnType<typeof inboundUsers> | undefined;
  let observe: ReturnType<typeof createObserver> | undefined;
  let receipts: ReturnType<typeof createObserver> | undefined;
  let controller: AbortController | undefined;
  const unsubscribe: (() => void)[] = [];
  function stop() {
    observe = undefined;
    receipts = undefined;
    inbound = undefined;
    evidence = undefined;
    controller?.abort();
    for (const off of unsubscribe.splice(0)) isolated(off)();
  }

  // Metadata-only; unlike llm_input this hook does not request access to
  // conversation content from a non-bundled plugin's host.
  if (allowed.includes("tools") || useGateway || useSpawns) api.on("model_call_started", isolated((event, ctx) => {
    if (!evidence) return;
    const run = agreed(event.runId, ctx.runId);
    const session = agreed(event.sessionKey, ctx.sessionKey);
    const sessionId = agreed(event.sessionId, ctx.sessionId);
    if (!run || !identifier(event.runId) || !session || !sessionId) {
      if (!run || (event.sessionKey !== undefined && ctx.sessionKey !== undefined && !session) ||
          (event.sessionId !== undefined && ctx.sessionId !== undefined && !sessionId)) {
        evidence.invalidate(event.runId);
        evidence.invalidate(ctx.runId);
      }
      return;
    }
    evidence.stamp(run, session, sessionId);
  }));
  if (trackSpawns || useReceipts) {
    // The spawn callback repeats the child's run. Only the accepted tool
    // result identifies the caller. Require both and a stamped child run.
    if (trackSpawns) api.on("subagent_spawned", isolated((event, ctx) => {
      const run = agreed(event.runId, ctx.runId);
      const key = agreed(event.childSessionKey, ctx.childSessionKey);
      if (!run || !key || !identifier(ctx.requesterSessionKey)) return;
      evidence?.spawn(run, key, ctx.requesterSessionKey);
      inbound?.(run);
    }));
    api.on("after_tool_call", isolated((event, ctx) => {
      if (receipts && evidence && !ctx.abortSignal?.aborted) isolated(toolReceipt)(receipts, evidence, event, ctx, native);
      if (!trackSpawns || !evidence || event.toolName !== "sessions_spawn" || ctx.toolName !== event.toolName || event.error !== undefined ||
          ctx.abortSignal?.aborted || !agreed(event.toolCallId, ctx.toolCallId)) return;
      const parent = agreed(event.runId, ctx.runId);
      const session = ctx.sessionKey;
      const result = event.result as Row | undefined;
      const child = result?.details as Row | undefined;
      if (!parent || result?.isError || child?.status !== "accepted") return;
      // The requester can commit a waiting message marked final_answer and
      // resume in a separate run with no reference to the original prompt.
      const requester = evidence.replyLink(parent);
      requester.delegated = true;
      inbound?.(parent);
      const sessionId = identifier(session) && evidence.tool(parent, session, ctx.sessionId);
      if (!identifier(session) || !identifier(sessionId) || !identifier(child.runId) || !identifier(child.childSessionKey) ||
          child.runId === parent || child.childSessionKey === session) {
        requester.incomplete = true;
        return;
      }
      evidence.spawn(child.runId, child.childSessionKey, session, { run: parent, session, sessionId });
      inbound?.(child.runId);
    }));
  }
  if (useInbound) {
    api.on("message_received", isolated((event, ctx) => {
      if (!inbound) return;
      const run = agreed(event.runId, ctx.runId);
      if (!run) { inbound(event.runId); inbound(ctx.runId); return; }
      const session = agreed(event.sessionKey, ctx.sessionKey);
      const message = agreed(event.messageId, ctx.messageId);
      const eventTurn = "turnId" in event ? event.turnId : undefined;
      const contextTurn = "turnId" in ctx ? ctx.turnId : undefined;
      const turn = agreed(eventTurn, contextTurn);
      if (!message || !agreed(message, event.metadata?.messageId) ||
          (!turn && (eventTurn !== undefined || contextTurn !== undefined))) return inbound(run);
      inbound(run, session, { message, turn });
    }));
    // 2026.9.2's default inbound mapper omits runId. Gateway chat.send
    // supplies MessageSid and runId together at agent dispatch instead.
    // Observe only IDs; never claim dispatch or invoke the dispatcher.
    api.on("reply_dispatch", isolated((event, ctx) => {
      if (!inbound || ctx.dispatchKind !== "agent" || !identifier(event.runId)) return;
      const input = event.ctx;
      const session = agreed(event.sessionKey, input.SessionKey);
      const message = input.MessageSidFull ?? input.MessageSid;
      if (!identifier(message) || event.isTailDispatch || input.InternalTurnSource ||
          (input.InputProvenance && input.InputProvenance.kind !== "external_user") ||
          (input.MessageSids && (input.MessageSids.length !== 1 || input.MessageSids[0] !== message)) ||
          !agreed(message, input.MessageSidFirst) || !agreed(message, input.MessageSidLast)) return inbound(event.runId);
      inbound(event.runId, session, { message });
    }), { eligibleDispatchKinds: ["agent"] });
    api.on("llm_input", isolated((event, ctx) => {
      if (!inbound) return;
      const run = agreed(event.runId, ctx.runId);
      if (!run || !identifier(event.runId)) { inbound(event.runId); inbound(ctx.runId); return; }
      const session = agreed(ctx.sessionKey, "sessionKey" in event ? event.sessionKey : undefined);
      const sessionId = agreed(event.sessionId, ctx.sessionId);
      const provenance = "inputProvenance" in ctx ? ctx.inputProvenance as Row | undefined : undefined;
      if (!sessionId || !identifier(event.sessionId) || (ctx.trigger !== undefined && ctx.trigger !== "user") ||
          (provenance !== undefined && provenance?.kind !== "external_user")) return inbound(run);
      if (session) evidence?.stamp(run, session, sessionId);
      inbound(run, session, { sessionId });
    }));
  }
  if (allowed.includes("sessions")) api.on("session_start", isolated((event, ctx) => {
    if (!observe) return;
    const session = agreed(event.sessionKey, ctx.sessionKey);
    const sessionId = agreed(event.sessionId, ctx.sessionId);
    if (session && sessionId) observe({ kind: "session", session, sessionId });
  }));
  if (allowed.includes("delivery")) api.on("message_sent", isolated((event, ctx) => {
    if (!observe || event.success !== true) return;
    const message = agreed(event.messageId, ctx.messageId);
    const { channelId: channel, accountId: account, conversationId: conversation } = ctx;
    // No sessionId in this SDK hook. Use only the transport identity.
    if (message && identifier(channel) && identifier(account) && identifier(conversation)) {
      observe({ kind: "delivery", message, channel, account, conversation });
    }
  }));

  api.registerService({
    id: "kastra-observations",
    stop,
    async start() {
      stop();
      controller = new AbortController();
      const { signal } = controller;
      try {
        const scope = await readBinding(AbortSignal.any([signal, AbortSignal.timeout(1500)]));
        const config = api.pluginConfig;
        if (!scope || signal.aborted || config?.observeActivity !== true) return;
        // A governance override must not silently observe a different login.
        if (config.deviceToken && config.deviceToken !== scope.token) return;
        if (config.apiBaseUrl && (typeof config.apiBaseUrl !== "string" || normalizeBaseUrl(config.apiBaseUrl) !== scope.base)) return;
        const finalText = build.finalReplies === true && allowed.includes("messages")
          ? await finalAnswerReader().catch(() => undefined) : undefined;
        if (signal.aborted) return;
        const emit = createObserver(scope, version, allowed, signal, message => api.logger.warn(message));
        // An ungranted v2 discovery (403) must not discard v1 jobs or anchors.
        if (useReceipts) receipts = createObserver(scope, version, allowed, signal, message => api.logger.warn(message));
        const events = api.runtime.events;
        const runs = runEvidence(emit);
        evidence = runs;
        if (finalText || useGateway || allowed.includes("tools") || allowed.includes("lifecycle") || allowed.includes("parents")) {
          unsubscribe.push(events.onAgentEvent(isolated(({ sessionKey: session, sessionId, runId: run, stream, data, seq, agentId }) => {
            if (signal.aborted) return;
            if (!identifier(session) || !identifier(run) || !Number.isSafeInteger(seq) || seq <= 0) return;
            if (sessionId !== undefined && !identifier(sessionId)) return;
            const identity = { session, sessionId, run };
            const phase = data.phase;
            if (stream === "tool" && (phase === "start" || phase === "result") && identifier(data.toolCallId)) {
              // Use the same incarnation for both schemas, even when only
              // the tool envelope has it. Never enrich a disputed identity.
              const id = useReceipts ? agreed(sessionId, data.sessionId) : sessionId;
              const disputed = useReceipts && ((!id && data.sessionId !== undefined) ||
                !agreed(run, data.runId) || !agreed(session, data.sessionKey));
              emit({ kind: phase === "start" ? "tool_call" : "tool_result", session, run,
                attempt: useReceipts && !disputed ? attemptId(native, data.toolCallId, data.attemptId) : undefined,
                sessionId: runs.tool(run, session, disputed ? sessionId : id), call: data.toolCallId });
              if (receipts && !disputed && phase === "result" && identifier(data.name)) {
                toolReceipt(receipts, runs, { toolName: data.name, toolCallId: data.toolCallId, attemptId: data.attemptId,
                  error: data.error, aborted: data.aborted, agentId: data.agentId,
                  runId: data.runId, sessionKey: data.sessionKey, sessionId: data.sessionId, isError: data.isError, result: data.result },
                  { toolName: data.name, runId: run, sessionKey: session, sessionId, agentId }, native);
              }
            }
            if (stream !== "lifecycle") return;
            // Disarm even pending preflights before a stamp can pair the input.
            // Tool identity remains useful after cancellation or delegation.
            const terminal = phase === "end" || phase === "error";
            // OpenClaw can report an ordinary tool error after cancelling the
            // run, without an abort signal. Keep the pair, not a guessed outcome.
            if (terminal && data.aborted === true) runs.replyLink(run).aborted = true;
            if ((terminal && (phase === "error" || data.aborted === true || (data.yielded === true && !runs.replyLink(run).delegated))) ||
                (phase === "start" && identifier(data.parentRunId) && data.parentRunId !== run)) {
              runs.replyLink(run).valid = false;
              runs.replyLink(run).ended = false;
              inbound?.(run);
            }
            if (phase === "start") {
              if (sessionId) {
                runs.stamp(run, session, sessionId);
                runs.replyLink(run).started = true;
              }
              emit({ kind: "started", ...identity, sequence: seq });
              // Only a qualified explicit run reference. subagent_spawned's
              // context repeats the *child* run; requesterSessionKey is not a run.
              if (sessionId && identifier(data.parentRunId) && data.parentRunId !== run) {
                emit({ kind: "parent", ...identity, sessionId, parent: data.parentRunId });
              }
            } else if (terminal && (data.aborted === undefined || typeof data.aborted === "boolean")) {
              if (sessionId) runs.stamp(run, session, sessionId);
              if (sessionId && phase === "end" && !data.aborted && (data.yielded === undefined || typeof data.yielded === "boolean")) {
                runs.replyLink(run).ended = true;
                runs.replyLink(run).yielded = data.yielded === true;
              }
              // A continuation can have a new run ID. Never complete its
              // predecessor or count a yielded agent as still executing.
              if (data.yielded !== undefined && data.yielded !== false) {
                if (phase === "end" && data.yielded === true && !data.aborted) {
                  emit({ kind: "waiting", ...identity, sequence: seq });
                }
                return;
              }
              emit({ kind: data.aborted ? "cancelled" : phase === "error" ? "failed" : "completed", ...identity, sequence: seq });
            }
          })));
        }
        if (allowed.includes("messages")) {
          unsubscribe.push(events.onSessionTranscriptUpdate(isolated(update => {
            if (signal.aborted) return;
            const session = agreed(update.target.sessionKey, update.sessionKey);
            const sessionId = agreed(update.target.sessionId, update.sessionId);
            const { messageId: message, runId: run } = update;
            if (!session || !sessionId || !identifier(message) || (run !== undefined && !identifier(run))) return;
            const row = update.message as Row | undefined;
            if (!row || (row.role !== "user" && row.role !== "assistant")) return;
            // Transport and transcript message IDs are different namespaces.
            // Select one user producer per build; never emit both for a turn.
            if (useInbound && row.role === "user") return;
            const updateTurn = "turnId" in update ? update.turnId : undefined;
            const turn = agreed(updateTurn, row.turnId);
            const identity = { session, sessionId, message, run, turn };
            const native = row.__openclaw as Row | undefined;
            const validTurn = (turn || (updateTurn === undefined && row.turnId === undefined)) &&
              (native?.turnId === undefined || native.turnId === turn);
            const visible = row.display !== false && row.visible !== false && !row.hidden && !row.runtimeContextCarrier;
            const stamped = run && agreed(run, row.runId) && agreed(run, native?.runId);
            const linked = finalText && stamped && validTurn && visible;
            if (row.role === "user") {
              if (useGateway) return runs.user({ session, sessionId, message, turn }, row, native, !run && !!validTurn && visible,
                !run && validTurn ? agreed(update.target.agentId, update.agentId) : undefined);
              const link = run ? runs.replyLink(run) : undefined;
              if (link?.childKey || internalInput(row.provenance as Row | undefined)) {
                if (link) link.valid = false;
                return;
              }
              emit({ kind: "user_message", ...identity }, linked ? link : undefined);
            } else {
              if (useGateway && stamped) runs.stamp(stamped, session, sessionId);
              const continuation = useGateway && host === "2026.11.6" && useSpawns && allowed.includes("lifecycle") && linked && !turn && stamped && native?.runId === stamped
                ? runs.continuation({ session, sessionId, run: stamped }, agreed(update.target.agentId, update.agentId)) : undefined;
              emit({ kind: "assistant_message", ...identity, continuation }, linked ? () => finalText(row) : undefined);
            }
          })));
        }
        if (useInbound) inbound = inboundUsers(emit);
        observe = emit;
      } catch { if (!signal.aborted) stop(); }
    },
  });
}
