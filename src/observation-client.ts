import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { parse } from "smol-toml";
import { DEFAULT_API_BASE_URL, kastraEdgeConfigPath } from "./config.js";
import { normalizeBaseUrl } from "./urls.js";

const capabilities = {
  session: "sessions", tool_call: "tools", tool_result: "tools", parent: "parents",
  started: "lifecycle", waiting: "lifecycle", completed: "lifecycle", failed: "lifecycle", cancelled: "lifecycle",
  user_message: "messages", assistant_message: "messages", delivery: "delivery",
} as const;
export type Capability = typeof capabilities[keyof typeof capabilities] | "tool_receipts";
type ToolFact =
  | { stage: "tool"; outcome: "failed"; reason: "tool_error" }
  | { stage: "process"; outcome: "succeeded" | "failed" | "interrupted"; reason: "process_exit" }
  | { stage: "process"; outcome: "timed_out"; reason: "timeout" };
type Signal =
  | { kind: "session"; session: string; sessionId: string }
  | { kind: "tool_call" | "tool_result"; session: string; sessionId?: string; run: string; call: string; attempt?: string }
  | ({ kind: "tool_receipt"; session: string; sessionId: string; run: string; call: string; attempt: string } & ToolFact)
  | { kind: "parent"; session: string; sessionId: string; run: string; parent: string; caller?: { session: string; sessionId: string } }
  | { kind: "started" | "waiting" | "completed" | "failed" | "cancelled"; session: string; sessionId?: string; run: string; sequence: number }
  | { kind: "user_message" | "assistant_message"; session: string; sessionId: string; run?: string; turn?: string; message: string;
      inbound?: true; runlessInput?: true; continuation?: { run: string; valid(): boolean } }
  | { kind: "delivery"; channel: string; account: string; conversation: string; message: string };

// Keep observation credentials and binding together. Never redirect the Edge
// login to a plugin-configured host or let a bad binding break enforcement.
export async function readBinding(signal: AbortSignal) {
  const edge = parse(await readFile(kastraEdgeConfigPath(), { encoding: "utf8", signal }));
  const binding = edge.openclaw_observation_binding;
  const token = edge.device_handle;
  if (typeof binding !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(binding) ||
      binding === "00000000-0000-0000-0000-000000000000" || typeof token !== "string" || !/^[!-~]+$/.test(token)) return;
  const base = edge.api_base_url ?? DEFAULT_API_BASE_URL;
  if (typeof base !== "string") return;
  return { binding, token, base: normalizeBaseUrl(base) };
}
type Binding = NonNullable<Awaited<ReturnType<typeof readBinding>>>;

function encode(scope: Binding, version: string, event: Signal) {
  // Length-unambiguous tuples, domain-separated even for identical native strings.
  function id(...tuple: (string | number)[]) {
    const bytes = createHmac("sha256", scope.token)
      .update(JSON.stringify(["observation_v1", "openclaw", version, scope.binding, ...tuple])).digest();
    bytes[6] = (bytes[6] & 15) | 0x80;
    bytes[8] = (bytes[8] & 63) | 0x80;
    const hex = bytes.toString("hex", 0, 16);
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  // sessions.reset rotates the ID without changing the key. Never look up
  // the latest ID for a key: this event may belong to a retired incarnation.
  let session_id: string;
  let message_id: string | undefined;
  if (event.kind === "delivery") {
    message_id = id("delivery", event.channel, event.account, event.conversation, event.message);
    session_id = id("standalone-delivery", message_id);
  } else if (event.sessionId !== undefined) {
    session_id = id("session", event.session, event.sessionId);
    if ("message" in event) message_id = id(event.inbound ? "inbound" : "transcript", session_id, event.message);
  } else if ("run" in event && event.run) {
    session_id = id("run-only-session", event.session, event.run);
  } else {
    throw new Error("Missing observation identity");
  }
  const run_id = "run" in event && event.run ? id("run", session_id, event.run) : undefined;
  const turn_id = "turn" in event && event.turn ? id("turn", session_id, event.turn) : undefined;
  const call_id = "call" in event ? id("call", session_id, event.run, event.call) : undefined;
  const attempt_id = "attempt" in event && event.attempt ? id("tool-attempt", call_id!, event.attempt) : undefined;
  if (event.kind === "tool_receipt") {
    // A repeated call ID alone cannot distinguish a retry from redelivery.
    if (!attempt_id) throw new Error("Missing tool attempt");
    const { stage, outcome, reason } = event;
    const occurrence_id = id("tool-receipt", attempt_id, stage, outcome, reason);
    const body = JSON.stringify({ schema_version: 2, kind: event.kind, occurrence_id, session_id, run_id, call_id,
      attempt_id, stage, outcome, reason });
    return { body, run_id };
  }
  const sequence = "sequence" in event ? event.sequence : undefined;
  const occurrence_id = id("occurrence", event.kind, session_id, message_id ?? attempt_id ?? call_id ?? run_id ?? session_id, sequence ?? 0);
  const parent_session_id = event.kind === "parent" && event.caller
    ? id("session", event.caller.session, event.caller.sessionId) : undefined;
  const reply_to_run_id = event.kind === "assistant_message" && event.continuation ? id("run", session_id, event.continuation.run) : undefined;
  const body = JSON.stringify({ schema_version: 1, kind: event.kind, occurrence_id, session_id, run_id, reply_to_run_id, turn_id, call_id, attempt_id, message_id,
    parent_run_id: event.kind === "parent" ? id("run", parent_session_id ?? session_id, event.parent) : undefined, parent_session_id, sequence });
  return { body, run_id, reply_to_run_id, turn_id, message_id };
}

async function readGrant(response: Response) {
  if (response.status !== 200 || response.headers.get("cache-control")?.toLowerCase() !== "no-store" || !response.body) {
    await response.body?.cancel();
    return;
  }
  const reader = response.body.getReader();
  const bytes = Buffer.alloc(4096);
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > bytes.length) return;
      bytes.set(value, size);
      size += value.length;
    }
  } finally { await reader.cancel(); }
  const raw = bytes.toString("utf8", 0, size);
  const grant = JSON.parse(raw);
  // This bare grant contains only ASCII labels and integers. Require a
  // lossless round trip to reject duplicate keys and rounded revisions.
  if (JSON.stringify(grant) !== raw.replace(/[ \t\r\n]/g, "") || !grant || typeof grant !== "object" || Array.isArray(grant)) return;
  return grant;
}

async function observationGrant(response: Response, receipts: boolean) {
  const grant = await readGrant(response);
  const known: readonly string[] = receipts ? ["tool_receipts"] : Object.values(capabilities);
  if (grant?.schema_version !== (receipts ? 2 : 1) ||
      Object.keys(grant).length !== 3 || !Number.isSafeInteger(grant.revision) || grant.revision <= 0 ||
      !Array.isArray(grant.capabilities) || new Set(grant.capabilities).size !== grant.capabilities.length ||
      !grant.capabilities.every((c: unknown) => typeof c === "string" && known.includes(c))) return;
  return { revision: String(grant.revision), capabilities: grant.capabilities as Capability[] };
}

const concurrency = 16;
const backlog = 256;
const backoff = [250, 750, 2000];
const transient = new Set([408, 500, 502, 503, 504]);
// Shared completion state only. Jobs never reference a host event, link or reader.
type Receipt = { accepted?: Promise<boolean>; consumed: boolean };
type Outcome = "never sent" | "unconfirmed" | "rejected" | "acknowledged";
type Job = { metadata: string; required: Capability[]; expires: number; receipt?: Receipt; outcome: Outcome };
type Result = boolean | "retry";

export function createObserver(scope: Binding, version: string, allowed: readonly Capability[], stopped: AbortSignal,
    warn: (message: string) => void = console.warn) {
  let pending = 0;
  const priority: Job[] = [];
  const ordinary: Job[] = [];
  const warned = new Set<string>();
  function report({ outcome }: Job, reason?: "backlog full" | "expired" | "retry limit" | "cancelled") {
    if (outcome === "acknowledged") return;
    const message = `[kastra] Observation ${outcome}${reason ? `: ${reason}` : ""}.`;
    if (warned.has(message)) return;
    warned.add(message);
    try { warn(message); } catch { /* Never affect enforcement. */ }
  }
  // Only opaque identities and user receipt completion, never answers or grants.
  // Keep the link through preflight so a competing prompt can cancel a pending upload.
  type Anchor = { message: string; receipt: Receipt; link: { valid: boolean; delegated?: boolean } };
  const users = new Map<string, Anchor>();
  const runless = new Set<string>();
  const cancelled = new Set<string>();
  const toolReceipts = new Set<string>();
  // This revision can only disqualify old work, never authorize a POST.
  let observedRevision: string | undefined;
  let deferred = new AbortController();
  function discard() {
    const waiting = priority[0] ?? ordinary[0];
    priority.length = ordinary.length = 0;
    // Disarm old links without allowing duplicate callbacks to re-arm them.
    for (const user of users.values()) user.receipt.consumed = true;
    deferred.abort();
    deferred = new AbortController();
    if (waiting) report(waiting, "cancelled");
  }
  stopped.addEventListener("abort", () => { discard(); users.clear(); runless.clear(); cancelled.clear(); toolReceipts.clear(); }, { once: true });
  async function stillBound(signal: AbortSignal) {
    const current = await readBinding(signal).catch(() => undefined);
    signal.throwIfAborted();
    if (current && current.binding === scope.binding && current.token === scope.token && current.base === scope.base) return true;
    discard();
    return false;
  }
  function failed(status: number): Result {
    if (status === 401 || status === 403 || status === 409) discard();
    return transient.has(status) ? "retry" : false;
  }
  async function send(job: Job, queued: boolean, text?: string, user?: Anchor): Promise<Result> {
    const { required, metadata, expires } = job;
    const remaining = Math.ceil(expires - performance.now());
    if (remaining <= 0) return false;
    const accepted = user?.receipt.accepted;
    const epoch = deferred.signal;
    const timeout = AbortSignal.timeout(Math.min(1500, remaining));
    const signal = AbortSignal.any(queued ? [stopped, epoch, timeout] : [stopped, timeout]);
    const endpoint = scope.base + "/api/v1/edge/devices/observations";
    const receipts = required[0] === "tool_receipts";
    const headers = {
      ...(receipts ? { "X-Kastra-Observation-Schema": "2" } : {}),
      Authorization: `Bearer ${scope.token}`, "Cache-Control": "no-cache, no-store",
      "X-Kastra-Observation-Binding": scope.binding, "X-Kastra-Adapter": "openclaw", "X-Kastra-Adapter-Version": version,
    };
    let uploading = false;
    try {
      // A delayed event loop can resume an await before the abort timer fires.
      if (!await stillBound(signal) || performance.now() >= expires) return false;
      // A redirect is terminal, not a fetch TypeError indistinguishable from a socket failure.
      const get = await fetch(endpoint, { signal, headers, redirect: "manual" });
      if (get.status !== 200) {
        await get.body?.cancel().catch(() => {});
        return failed(get.status);
      }
      const grant = await observationGrant(get, receipts);
      if (!grant || signal.aborted) return false;
      const { revision } = grant;
      if (epoch.aborted && observedRevision !== revision) return false;
      if (observedRevision && observedRevision !== revision) discard();
      observedRevision = revision;
      if (signal.aborted || !required.every(c => grant.capabilities.includes(c))) return false;
      const postHeaders: Record<string, string> = { ...headers, "Content-Type": "application/json", "X-Kastra-Observation-Revision": revision };
      let policyRevision: string | undefined;
      if (text !== undefined && user && await accepted && user.link.valid && !epoch.aborted) {
        if (!await stillBound(signal) || epoch.aborted || performance.now() >= expires) return false;
        const policy = user.link.valid && await fetch(endpoint, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(500)]), redirect: "error", method: "POST", body: metadata,
          headers: { ...postHeaders, "X-Kastra-Reply-Preflight": "1" },
        }).then(readGrant).catch(() => undefined);
        if (policy && Object.keys(policy).length === 1 && Object.hasOwn(policy, "policy_revision") &&
            Number.isSafeInteger(policy.policy_revision) && policy.policy_revision > 0) {
          policyRevision = String(policy.policy_revision);
        }
      }
      if (!await stillBound(signal) || observedRevision !== revision || performance.now() >= expires) return false;
      if (policyRevision && user?.link.valid && !epoch.aborted) {
        // Never replay an ambiguous text upload, even as a metadata POST.
        uploading = true;
        postHeaders["Content-Type"] = "text/plain; charset=utf-8";
        postHeaders["X-Kastra-Reply-Revision"] = policyRevision;
        postHeaders["X-Kastra-Reply-Event"] = Buffer.from(metadata).toString("base64url");
      }
      // Discovery and preflight cannot store an event. Once the receipt POST
      // starts, only a 204 can resolve uncertainty from an earlier attempt.
      const firstSubmission = job.outcome === "never sent";
      job.outcome = "unconfirmed";
      const receipt = await fetch(endpoint, { signal, redirect: "manual", method: "POST", body: uploading ? text : metadata, headers: postHeaders });
      if (receipt.status === 204) job.outcome = "acknowledged";
      else if (firstSubmission && receipt.status >= 400 && receipt.status < 500 && !transient.has(receipt.status)) job.outcome = "rejected";
      await receipt.body?.cancel().catch(() => {});
      return receipt.status === 204 || (!uploading && failed(receipt.status));
    } catch (error) {
      return !uploading && !stopped.aborted && !epoch.aborted && (timeout.aborted || error instanceof TypeError) ? "retry" : false;
    }
  }
  // Hold a worker slot during backoff. A live reply may await the initial
  // attempt, never retries. Only a later callback sees a recovered receipt.
  async function finish(job: Job, first: Promise<Result>) {
    const signal = deferred.signal;
    let result = await first;
    if (job.receipt) {
      job.receipt.accepted = undefined;
      // A reply racing the unsuccessful first receipt could not have preflighted.
      if (result === "retry" && !signal.aborted) job.receipt.consumed = false;
    }
    for (const ms of backoff) {
      if (result !== "retry" || signal.aborted) break;
      if (performance.now() + ms >= job.expires) return report(job, "expired");
      await delay(ms, undefined, { signal, ref: false }).catch(() => {});
      if (signal.aborted) break;
      result = await send(job, true);
    }
    if (job.receipt && result === true && !signal.aborted) job.receipt.accepted = Promise.resolve(true);
    if (job.outcome === "rejected") return report(job);
    if (signal.aborted) return report(job, "cancelled");
    if (performance.now() >= job.expires) return report(job, "expired");
    report(job, result === "retry" ? "retry limit" : undefined);
  }
  function start(job: Job, queued: boolean, text?: string, user?: Anchor) {
    pending++;
    const first = send(job, queued, text, user);
    if (job.receipt && !queued) job.receipt.accepted = first.then(result => result === true, () => false);
    void finish(job, first).catch(() => {}).finally(() => {
      pending--;
      // A sustained priority stream must not keep stale ordinary jobs alive.
      const now = performance.now();
      for (const queue of [priority, ordinary]) {
        while (queue[0]?.expires <= now) report(queue.shift()!, "expired");
      }
      const next = priority.shift() ?? ordinary.shift();
      if (next) start(next, true);
    });
  }
  return (event: Signal, reply?: { valid: boolean } | (() => string | undefined)) => {
    const required: Capability[] = [event.kind === "tool_receipt" ? "tool_receipts" : capabilities[event.kind]];
    if (event.kind === "tool_receipt" && (!allowed.includes("sessions") || !allowed.includes("tools"))) return;
    if (event.kind === "parent" && event.caller) required.push("sessions");
    const continuation = event.kind === "assistant_message" ? event.continuation : undefined;
    if (continuation) required.push("sessions", "parents", "lifecycle");
    if (stopped.aborted || !required.every(c => allowed.includes(c))) return;
    const { body, run_id, reply_to_run_id, turn_id, message_id } = encode(scope, version, event);
    if (Buffer.byteLength(body) > 1024) return;
    if (event.kind === "tool_receipt" && toolReceipts.has(body)) return;
    // The same commit may be published twice. This ID already includes the
    // transcript namespace, session key, incarnation, binding and build.
    if (event.kind === "user_message" && message_id && (!run_id || event.runlessInput)) {
      if (runless.has(message_id)) return;
      if (runless.size >= 256) runless.delete(runless.values().next().value!);
      runless.add(message_id);
    }
    // run_id already includes the exact session incarnation. Absence of a
    // native turn is a distinct key, not a wildcard or a fabricated turn.
    const key = run_id && `${reply_to_run_id ?? run_id}:${turn_id ?? ""}`;
    const anchor = key ? users.get(key) : undefined;
    // Even a dropped competing input must disarm a pending upload.
    if (event.kind === "user_message" && anchor && anchor.message !== message_id) anchor.link.valid = false;
    // Gateway abort and teardown can report the same cancellation at different sequences.
    if (event.kind === "cancelled" && run_id) {
      if (cancelled.has(run_id)) return;
      if (cancelled.size >= 256) cancelled.delete(cancelled.values().next().value!);
      cancelled.add(run_id);
    }
    const job: Job = { required, metadata: body, expires: performance.now() + 15_000, outcome: "never sent" };
    const urgent = event.kind === "user_message" || ["sessions", "parents", "lifecycle"].includes(required[0]);
    if (pending >= concurrency && priority.length + ordinary.length >= (urgent ? backlog : backlog - 32)) return report(job, "backlog full");
    if (event.kind === "tool_receipt") {
      if (toolReceipts.size >= 256) toolReceipts.delete(toolReceipts.values().next().value!);
      toolReceipts.add(body);
    }
    if (key && message_id && event.kind === "user_message" && typeof reply === "object" && !anchor) {
      if (users.size >= 256) {
        const oldest = users.keys().next().value!;
        users.get(oldest)!.link.valid = false;
        users.delete(oldest);
      }
      job.receipt = { consumed: false };
      users.set(key, { message: message_id, receipt: job.receipt, link: reply });
    }
    if (pending >= concurrency) {
      (urgent ? priority : ordinary).push(job);
      return;
    }
    // Keep the real execution on the wire. Only the external input's receipt
    // and one-shot budget are shared across its delegated continuations.
    const user = anchor && { ...anchor, link: { get valid() {
      return anchor.link.valid && (continuation ? continuation.valid() : !anchor.link.delegated);
    } } };
    let text: string | undefined;
    if (anchor?.receipt.accepted && user?.link.valid && !anchor.receipt.consumed && event.kind === "assistant_message" &&
        anchor.message !== message_id && typeof reply === "function") {
      anchor.receipt.consumed = true;
      try { text = reply(); } catch { /* Unreadable content is metadata-only. */ }
      if (text === undefined) anchor.receipt.consumed = false;
    }
    start(job, false, text, user);
  };
}
