# @kastra_labs/openclaw

Kastra AI governance for [OpenClaw](https://github.com/openclaw/openclaw): a
`before_tool_call` hook evaluates every tool call against your Kastra tenant
policies via `POST /v1/hooks/evaluate` — **allow**, **block** (DENY), or **hold for
human approval**. Edge can notify you about a Hold. Review it in the Kastra
dashboard while the hook waits. The optional `kastra-setup` skill uses a separate
OAuth connection to prepare policies and configure protected Gateway servers.

Version 0.3.0 uses the dedicated agent-hook route and requires its surface confirmation on decisions. Older plugin versions use `/v1/evaluate` and remain in Direct evaluate scope; upgrade the OpenClaw plugin separately from Kastra Edge. Deploy the matching backend before upgrading the plugin.

The default route remains deterministic evaluation. The optional semantic mode
below uses registered, device-bound tool argument checks instead.

For example, a Hold on sending email blocks delivery until a person approves it.
Version 0.4.0 blocks expired Holds even if a legacy checkpoint reports ALLOW.

## Install

If you use Activity, check the [enrollment requirements](#activity-evidence)
before upgrading. Earlier bindings do not transfer to a new build.

```bash
openclaw plugins install npm:@kastra_labs/openclaw
```

The plugin registers a 600-second budget for both hooks. Explicit OpenClaw
per-hook or plugin-wide overrides take precedence, and the plugin reserves time
inside that effective budget for cleanup and recording. Example configuration
in `~/.openclaw/openclaw.json`:

```json
{
  "plugins": {
    "entries": {
      "kastra": {
        "enabled": true,
        "hooks": { "timeouts": { "before_tool_call": 600000, "message_sending": 600000 } },
        "config": { "failMode": "closed" }
      }
    }
  }
}
```

## Connect the enforcement hook to Kastra

Complete device login **before** asking OpenClaw to install the chat profile.
With `failMode: "closed"` as shown above, an unconfigured hook blocks tool
calls, including the command that installs the profile. Account MCP OAuth
does not sign in the enforcement hook.

- **Same machine as kastra-edge:** run `kastra-edge login` as the user running
  OpenClaw. The plugin reads `~/.kastra/config.toml`.
- **Remote gateway / VPS:** after device login, merge the following into
  `plugins.entries.kastra.config` on the gateway, keeping `failMode` set to
  `closed`. Never send the device handle in chat.

```json
{
  "apiBaseUrl": "https://api.kastra.ai",
  "deviceToken": "<device handle from kastra-edge login>",
  "environment": "dev"
}
```

## Optional: configure hosted Kastra from private chat

The enforcement hook works without Account MCP. The bundled skill uses OpenClaw's
[per-requester OAuth](https://docs.openclaw.ai/cli/mcp/transports), available in
the 2026.9.2 host. On older hosts without this feature, keep enforcement only.
The operator must set `gateway.publicOrigin` to the OpenClaw Gateway's reachable
HTTPS origin for the `/oauth/mcp/callback` redirect.

1. Ask in private chat: “Set up my Kastra account connection.” The skill can
   install the profile with the operator's permission. To install manually,
   check `openclaw mcp list` first. If `kastra-account` is unused, run this from
   the installed plugin directory (`mcp set` replaces an existing entry):

   ```sh
   openclaw mcp set kastra-account "$(cat skills/kastra-setup/server.json)"
   ```

2. Ask OpenClaw to connect `kastra-account` in a private session. Open the
   personal sign-in link yourself. Never share it or use the shared operator
   `mcp login` flow. OpenClaw owns the OAuth session. The profile restricts the
   tool catalog to setup, separate from the hook's device login.
3. As a workspace admin or owner, select the environment and check **Allow
   policy drafts**, **Allow Gateway setup**, or both to propose tool access.
   Existing grants need fresh consent. Continue in a new message after sign-in.
4. With both permissions, try “In staging, connect our new ticket server.
   Propose write access for me alone to `create_ticket` with a Hold for human
   approval. Test both together with a fictional ticket.” Complete provider
   sign-in in Kastra. Discovery grants no access. The assistant gets `server_id`
   from `list_gateway_servers`, then `tool_id`, `contract_hash` and
   `catalog_version` from `list_gateway_tools` for that server. It uses your
   `membership_id` from `get_policy_setup` in the proposed grant and test.
   Synthetic tests do not execute provider tools.
5. Ask to submit a passing draft, then follow the review link to inspect the
   changes, risk indicators and results. Only a human can publish or approve a
   Hold in the dashboard.

To remove this operator-installed entry, run `openclaw mcp unset kastra-account`.
Uninstalling the hook alone does not remove an OpenClaw-managed MCP entry.

## Config reference

| Key | Default | Meaning |
|---|---|---|
| `apiBaseUrl` | `https://api.kastra.ai` (or TOML `api_base_url`) | Kastra backend |
| `deviceToken` | TOML `device_handle` | Bearer credential |
| `environment` | TOML `default_environment` | policy environment |
| `jurisdiction` | `us-east` (or TOML `default_jurisdiction`) | policy jurisdiction |
| `failMode` | `open` | `closed` blocks tools and enabled message governance when unconfigured or evaluation is unavailable |
| `governMessages` | `false` | also evaluate outbound chat replies (latency cost) |
| `observeActivity` | `false` | opt in to activity metadata and, only with separate build qualification and per-reply authorization, final assistant text |
| `semanticChecks` | `false` | opt in to registered semantic tool argument checks; requires the host/configuration contract below |
| `holdMaxWaitMs` | `540000` | max in-hook wait for approval (clamped ≤ 540 s) |

Nonempty host `api.pluginConfig` is authoritative. Legacy callers may supply
`event.context.pluginConfig` only when host configuration is absent or empty.
Message governance reads that same configuration snapshot once per invocation.

Note: keep OpenClaw's own exec-approvals on `allowlist`/`full` for commands you
govern through Kastra, or you'll be prompted twice for the same action.

## Semantic tool argument checks

This opt-in requires a **stable OpenClaw version qualified by your Kastra backend**
(2026.9.2 and 2026.11.6 in this release), enabled semantic checks, `failMode: "closed"`, and an effective `before_tool_call` timeout of
600000 ms. It uses the existing device login and selected environment:

```json
{ "semanticChecks": true, "failMode": "closed" }
```

Kastra must be the **only registered `before_tool_call` handler**. The host
gives each handler an isolated original argument object and merges parameter
changes afterward; moving Kastra later in the priority order would not expose
those changes. Semantic mode checks the public host registry at entry and before
dispatch and blocks if another handler is present, even when that handler would
only observe calls or match a different tool. Native plugins that register tools
without a `before_tool_call` handler remain compatible.

The plugin registers the installed host's exact contract through
`POST /v1/semantic/registrations`, then uses `POST /v1/semantic/check-event` for
check, approval resume, and dispatch. One UUIDv7 `X-Kastra-Operation-Id` binds all
stages of the invocation. A prepared check returns HTTP 202 without an ALLOW
decision; the native tool runs only after the separate HTTP 200 dispatch response
is ALLOW/dispatched and the
local outcome is durably recorded. A human-approved checkpoint is rechecked
through resume and dispatch using the same registration and operation, with no
second argument submission or classifier reroll.

This mode sends the complete tool name and arguments in a 1 MiB transport
envelope. With no matching semantic rule, the server reports
`semantic_status: not_applicable` and deterministic policy still applies.

In shadow mode, semantic verdicts are recorded and the tool call can proceed.
There is one size exception: if a semantic rule matches and the normalized
input exceeds 64 KiB, the server records a denial and blocks the call without
calling the classifier. Transport and authorization checks still apply in every
mode. Oversized transport or lossy input is refused before dispatch. The device's
registered environment selects policy; the legacy `jurisdiction` and actor
attributes of `/v1/hooks/evaluate` are not caller overrides on this route. HOLD waits
are limited to 480 seconds and require timeout DENY. Errors, missing login,
unsupported versions/budgets, contradictory replies, and unavailable services
block; there is no fallback to `/v1/hooks/evaluate` or `failMode=open`. The plugin owns
an abort deadline inside the host budget because a host timeout alone does not
cancel a hook's promise. Ambiguous dispatch responses are not retried.

An unrecognized stable host can attempt registration. If the backend refuses its
version, the plugin blocks before sending tool arguments. Once the backend
qualifies a compatible release, this plugin can use it without reinstalling.
Standard tool policies have no host-version gate.

The journal records `operationId` and `registrationId` for this mode. It does
not restart an interrupted host invocation or prove that an authorized tool
executed. Semantic tool arguments do **not** cover tool results, final agent
answers, `message_sending`, provider-executed tools, or a disabled/unloaded
plugin. The native host and tool implementations remain trusted. Use a governed
MCP result path when result delivery also requires a semantic check.

## Activity evidence

The standard `before_tool_call` evaluation carries the host's optional `runId`
and `toolCallId` as `x-kastra-attr-turn-id` and `x-kastra-attr-tool-use-id`.
The local outcome uses the same IDs. The event and context must agree when
both supply a value. Malformed or conflicting identifiers are omitted, not
clipped or recovered from arguments, text, timestamps or a session key. A
policy decision is not proof of tool execution or a completed turn. Semantic
checks do not send a second standard evaluation for Activity.

`governMessages` remains off by default. Enabling it evaluates each outbound
payload as `openclaw_message` before sending, not as an observed or delivered
assistant reply. OpenClaw SDK 2026.9.2's `PluginHookMessageContext` explicitly
does not guarantee outbound `runId`. Neither a thread nor a session identifies
the originating turn. An explicit outbound run ID remains local journal
metadata only.

### Optional device observations (`observation_v1`)

**Off by default.** Setting `observeActivity` alone sends
nothing. This path is independent of `governMessages`, `semanticChecks`, the
outcome journal and policy evaluation. It cannot allow, block or alter an action.
All of these conditions must hold:

1. The Gateway loads the plugin in full mode and starts its observation service.
   `plugins.entries.kastra.config.observeActivity` must be boolean `true`.
   The installed package version and host-reported plugin version must agree,
   and that exact plugin/OpenClaw runtime, OS and CPU must qualify the specific signal
   in `src/observations.ts`. No version ranges or event-provided settings apply.
2. The Edge TOML file on the Gateway has a `device_handle` and a separate,
   server-issued top-level `openclaw_observation_binding` (canonical nonzero
   UUID). The observer uses Edge's `api_base_url` or the standard API default.
   Conflicting plugin token or API overrides disable observation. It rechecks
   this login, endpoint and binding before discovery; restart after changes.
3. For each event the device gets a fresh `200`, `Cache-Control: no-store`
   grant from `/api/v1/edge/devices/observations` for adapter `openclaw`, build
   `<plugin-version>+openclaw.<host-version>.<platform>-<arch>` (Node platform and architecture) and that binding. Only a matching
   capability permits one receipt with the returned revision. Only `204` accepts a receipt.
   The plugin follows no redirects and caches no grants. It retries identical
   metadata after network failures, timeouts or HTTP 408, 500, 502, 503 or 504.
   Each attempt rechecks the binding and requests a fresh grant. A changed
   binding or revision, revocation, `409` or service stop discards pending work.

Up to 16 workers send metadata. The in-memory backlog holds 256 entries,
reserving 32 slots for user, session, parent and lifecycle signals. Each entry
expires after 15 seconds, with up to four 1.5-second attempts separated by
250, 750 and 2000 ms. Overflow, expiry and exhausted retries each log one
warning per service lifetime. Nothing survives restart. A recovered prompt
receipt can authorize a later callback, never replay a missed answer.

OpenClaw's `sessions.reset` can reuse `sessionKey` while rotating `sessionId`.
The observer derives the session UUID from **both** values on the event, then
scopes run, call, transcript message and occurrence IDs to that UUID. A late
event carrying the pre-reset ID stays with the old session. There is no lookup
of the current session by key.

- `session_start` and `onSessionTranscriptUpdate` require the key and ID.
  Transcript rows also require a user/assistant role and stable message ID;
  a missing run ID stays absent unless the Gateway proof below matches.
  Repeated runless user commits are suppressed by the exact transcript
  message ID within that incarnation (256 recent IDs per service, not text).
- `api.runtime.events.onAgentEvent` requires a key, run ID and positive native
  sequence. Tool `start`/`result` also require a call ID. Lifecycle `start`,
  `end` and `error` use the per-run sequence; explicitly aborted terminals
  mean cancellation. An explicit non-aborted `end` with `yielded: true`
  reports waiting. A continuation with a different run ID cannot complete
  the waiting run. A finishing event alone does not establish completion.
  OpenClaw 2026.11.6 can stamp `sessionId` on lifecycle but omit it on tools.
  A tool can use a previously witnessed binding of that exact `runId` and
  `sessionKey` to one `sessionId` from lifecycle, `model_call_started`, or
  the build's run-stamped input/assistant path. A conflict disables enrichment.
  Otherwise an unstamped event stays isolated by key and run; no backfill.
  Malformed IDs are rejected rather than treated as absent.
- A distinct `data.parentRunId` on a session-stamped lifecycle start can match
  only a parent independently observed in that same session incarnation.
  SDK 2026.9.2 does not guarantee this field; `subagent_spawned` repeats the
  child run, not its parent. A cross-session link requires both `sessions`
  and `parents` grants, a matching `subagent_spawned` notification, an
  accepted `sessions_spawn` result from the caller's `after_tool_call` and
  the stamped child run. The caller's session and run are independently
  scoped to its own incarnation. No arguments or tool text are inspected.
- Successful `message_sent` has no session ID and no reliable run association.
  Each channel/account/conversation/transport-message tuple gets its own
  standalone UUID, independent of any session key or run ID. Retries reuse it.
  This does not prove receipt by a person.

The metadata body contains only schema, kind, opaque UUIDs and
applicable lifecycle sequence. Device-keyed HMAC scopes IDs to binding and
build; no raw native IDs, tool names, arguments, results, text or timestamps
are included. Missing or conflicting required identities are skipped.

**Final assistant text is separately gated.** Only a build qualified for both
`messages` and `finalReplies` can use the inline `onSessionTranscriptUpdate`
payload. It needs `stopReason: "stop"` and explicit `final_answer` phase on
the message or v1 text block signature. Thinking, commentary, tool calls,
streaming and delivery are not answer sources. No history or transcript file
is read. The user metadata receipt must succeed first. Direct replies need
the same session key, session ID and explicit `runId`. If either row has a native `turnId`,
both must have the same one.

**Gateway transcript route (`userSource: "gateway"`, build-only).** In the
2026.11.6 package, `createGatewayChatUserTurnController` (`chat.send`) and
`prepareAgentRunUserTurn` (`agent`) both persist `buildRunUserTurnIdempotencyKey`
on the user message. The observer compares the entire `idempotencyKey` to
`<independently observed runId>:user` in the **same key and incarnation**.
It never extracts a run from that suffix: other recorders use unrelated
logical IDs. An exact lifecycle or model-call stamp can arrive before or
after the user commit; a committed assistant can itself supply the stamp.
The observer retains only IDs and link state for 256 entries per service.
An unmatched candidate can expire without a receipt. No answer is held for
a later user. There is no history lookup, prompt hook or dispatch interception.

This route requires a visible, unambiguous, committed user with explicit
`provenance.kind: "external_user"`. Normal external `chat.send` supplies it;
`agent` can omit it. Untagged `agent` input stays unlinked even when its key
looks right. Steering, hidden/blocked inputs, competing commits and mismatched
IDs cannot authorize a reply. Missing or conflicting evidence leaves the
assistant metadata-only. Neither a native `turnId` nor a sender is synthesized.
After an accepted `sessions_spawn`, a caller may commit a waiting message as
`final_answer`. The plugin disarms that caller's reply even when parent links
are disabled. Child output and interim messages stay metadata-only. Internal
notifications and delegated inputs do not count as user messages.

On 2026.11.6 a later requester can supply the final answer only with sessions,
messages, parents and lifecycle enabled. The plugin matches the internal
`subagent_announce` or `subagent_settle` commit to the stamped continuation
and reconstructs its exact key from the complete child batch, including
nested continuations. The requester must have the same session incarnation
as the external input. The plugin keeps the actual `run_id` and names the
original prompt run separately in `reply_to_run_id`. Both paths share one
reply allowance. Missing, competing or revoked evidence prevents text capture.
The SDK no longer exports `isSilentReplyPayloadText` in 2026.11.6; text
containing `NO_REPLY` or `HEARTBEAT_OK` is conservatively excluded.

OpenClaw 2026.9.2's inline publisher stamps terminal assistant rows with
`runId`, not user rows. A build qualified with `userSource: "inbound"` uses
one alternative user source and ignores transcript user rows to avoid counting
the same message twice. It joins an explicit `message_received` message ID,
session key and run ID to `llm_input` with that same key and run ID plus a
session ID. The installed default inbound mapper can omit `runId`. Gateway
`chat.send` also provides an explicit `MessageSid` and run ID at agent
`reply_dispatch`; the observer reads only identity and eligibility fields,
never claims dispatch or accesses the prompt. Repeated callbacks do not add
rows. Conflicting IDs invalidate the join, including while a receipt is pending.
Without an exact pair the assistant stays metadata-only. No timestamps,
history, prompt comparison or lookup of the most recent session are used.

For eligible replies, the device POSTs the assistant metadata with
`X-Kastra-Reply-Preflight: 1`. Only `200`, `Cache-Control: no-store` and a
single positive integer `policy_revision` permit a one-shot UTF-8 text receipt
(up to 256 KiB), **instead of** a metadata receipt. That POST carries the same
metadata as unpadded base64url in `X-Kastra-Reply-Event` and the policy revision
in `X-Kastra-Reply-Revision`. Any other preflight, including `204`, permits
metadata only. The plugin never journals, logs or retries the answer.

`npm test -- src/observations.test.ts` exercises the installed SDK event bus,
hook fixtures and a loopback HTTP server with test-only qualification. This
does not qualify real Gateway producers, retries, concurrent turns, multipart
delivery or backend retention and deduplication.

The 0.4.3 candidate targets OpenClaw 2026.11.6 on `darwin-arm64`.
Its label is `0.4.3+openclaw.2026.11.6.darwin-arm64`. Edge must disclose
final assistant text before enrollment. Edge 0.14.6 cannot enroll this build.
The workspace owner must separately allow this exact build. A provider or
Gateway that omits the final-answer marker yields metadata only. The private
0.4.2 build remains metadata-only. `governMessages` is a separate policy gate.

To migrate an enrolled installation once compatible Edge and backend versions
are available:

1. Turn off `observeActivity` and restart the Gateway. Revoke the old binding
   with `kastra-edge observations disable openclaw`. Stop if revocation fails.
2. Install the new plugin. Preview `kastra-edge observations enable openclaw --dry-run`
   and check the exact build and environment. Add `--tool-receipts` only if
   you also want outcome metadata. Repeat the chosen command without `--dry-run`
   to review and confirm fresh enrollment.
3. Re-enable `observeActivity` and restart the Gateway. A rollback also requires
   revocation and fresh enrollment for the restored build, without `--tool-receipts`.
   Never restore an old binding from a backup.

The server must separately grant schema 2
`tool_receipts`. The native call ID identifies the attempt within its run. A tool
result alone does not establish success. Only typed terminal `exec` details
can establish a process outcome; arguments, output and error text are not sent.

Version 0.4.1 ships one qualified v1-only build: OpenClaw 2026.11.6 on
`darwin-arm64`, with sessions, parents, lifecycle, tools and messages,
Gateway user input and final replies. It reports as
`0.4.1+openclaw.2026.11.6.darwin-arm64`. The connected backend must also
qualify that label, and the device needs an observation binding from
`kastra-edge observations enable openclaw`. Every other host version or
platform stays metadata-free until it is qualified the same way.

#### Disposable Gateway probe for another host or platform (not a release)

1. Copy this working tree (including untracked source, excluding `.git`,
   `dist` and `node_modules`) to a temporary directory. There run `npm ci`,
   `npm run check` and `node -p 'process.platform+"-"+process.arch'`. **Only
   in the disposable copy**, add a row like the shipped one to the
   `qualifiedBuilds` array in `src/observations.ts`, substituting the actual
   host version, Node platform/architecture and package version. Run
   `npm run build` and `npm pack --ignore-scripts`. Never publish or commit
   this build.

   ```ts
   { plugin: "<package version>", host: "<host version>", platform: "<platform-arch>",
     capabilities: ["sessions", "parents", "lifecycle", "tools", "messages"], userSource: "gateway", finalReplies: true }
   ```

2. Install the tarball in an isolated 2026.11.6 test profile with the same
   loopback model, harmless tool and mock Kastra API as your probe. Do not
   load the source tree's pinned development SDK as the Gateway. Enable
   `plugins.entries.kastra.config.observeActivity: true`, keep governance on,
   and restart with `KASTRA_CONFIG` pointing to the disposable Edge fixture
   (test handle, binding and loopback URL only). No `allowConversationAccess`
   change is needed. The fixture must grant the five capabilities, accept
   metadata with `204` and return the separate reply grant described above.
3. From the same isolated profile, with **no production credentials**, send
   a direct user request. Use a fresh request idempotency key per new turn.

   ```sh
   openclaw gateway call chat.send --params '{"sessionKey":"agent:main:kastra-probe","message":"Use the test tool once and reply OK.","idempotencyKey":"probe-chat-01"}'
   openclaw gateway call agent --params '{"sessionKey":"agent:main:kastra-probe","message":"Use the test tool once and reply OK.","inputProvenance":{"kind":"external_user"},"idempotencyKey":"probe-agent-01"}'
   ```

4. For each proven turn expect one user receipt, matching opaque session/run
   IDs on lifecycle, call, result and final preflight, paired `call_id`, no
   invented `turn_id`, and one authorized text POST matching the preflight
   metadata. Inspect only ID equality, flags and receipt types, never prompts,
   tool payloads or credentials. Repeat `agent` with a fresh key and no
   provenance: if the row is untagged, expect no reply preflight. Repeat
   `chat.send` with preflight returning `204`: expect assistant JSON only.
5. Repeat with one child and a nested `sessions_yield` chain. Expect one
   external input, a parent link per spawn and one final requester text POST
   with a distinct run and the original `reply_to_run_id`. Return `503` once
   on start and drop the first input acknowledgment. Verify retries preserve
   occurrence IDs and don't duplicate the input, answer or tool runs.
   Discard the profile, fixture and tarball afterwards.

## Known limitation

The `before_tool_call` hook only sees tool calls OpenClaw executes locally.
**Provider-executed (server-side) tools** — those the model provider runs on its
own infrastructure — never reach the hook, so Kastra cannot govern them. This is
the same blind spot the Claude Code and Codex integrations have.

Governance also requires the plugin to be enabled and successfully loaded.
An unloaded/disabled plugin cannot block calls or write outcomes; monitor
OpenClaw's plugin diagnostics. Host/process crashes and other plugins modifying
an action after this hook are outside this plugin's enforcement boundary.
Route traffic only after OpenClaw's `/readyz` succeeds; `/healthz` is liveness,
not confirmation that startup plugins are ready. Validate plugin loading and a
known DENY policy before admitting governed traffic.

## Failure Behavior

The table below describes the default deterministic route. Semantic mode uses
the stricter failure and size rules above.

| Outcome | Behavior |
|---|---|
| Valid policy ALLOW / DENY | Allow / block, recording decision and rule IDs when supplied |
| Missing token or invalid configuration | Follow `failMode`; record every unconfigured bypass |
| Evaluation network, authentication, rate-limit or other service failure (except missing routes below) | Follow `failMode`; record `evaluate_error` (a policy DENY on HTTP 403 still blocks) |
| Missing hook route (404/405/501), or a decision without agent_hook confirmation | Block even in open mode; no legacy-route fallback |
| Malformed or contradictory decision envelope | Block even in open mode |
| Unexpected HTTP status or a body Kastra did not write | Follow `failMode`; record `evaluate_error` |
| Human-approved HOLD | Allow with `hold_approved` |
| Server-confirmed expired HOLD | Block with `hold_expired`, even for a legacy timeout allowance |
| Pending HOLD when the host budget ends the wait, on cancellation, or on wait failure | Block and attempt bounded backend cancellation; never infer timeout ALLOW locally |
| Pending HOLD once the review itself has expired | Read once more for a recorded approval. Block if still pending or unreadable. |
| Non-JSON or lossy input | Block even in open mode |
| Oversized input | Clip to 256 KiB, set `x-kastra-attr-tool-input-truncated`, and evaluate |
| Outcome journal cannot be durably written | Block even in open mode |

Tool input and outbound message content are sent in full, up to 256 KiB of
serialized JSON. Recipient, channel, account, conversation, and thread context
are included when available. The device token is used only as the authentication
credential, not copied into the evaluation actor.

Lowercase and uppercase HOLD timeout values are accepted; an absent or empty
one means DENY, matching every other Kastra client. Missing, null, or empty
optional correlation IDs mean unavailable metadata, not a malformed decision.
Unknown decisions, mismatched checkpoint IDs, and contradictory status/decision
combinations still block.

Inputs must be values `JSON.stringify` represents exactly: plain objects and
arrays, JSON primitives, `undefined` property values (dropped, as JSON does),
and `Date` (ISO 8601). Class instances, `Date` subclasses, getters, sparse
arrays, non-finite numbers, cycles, and custom serialization are rejected rather
than shown to policy as something the tool will not act on; `failMode=open` does
not bypass that.

`x-kastra-attr-openclaw-channel` remains the provider name, such as `slack`,
never an opaque destination ID. Both hooks resolve it the same way: the host's
own requester channel first, then a legacy explicit provider, a routed session,
or a recognized host provider ID; otherwise it is omitted. Generic tool sessions
may not identify a provider, so policies requiring it should handle missing
context.
Run and tool-call IDs use `x-kastra-attr-turn-id` and `x-kastra-attr-tool-use-id`.
Message account/conversation IDs are included in the JSON tool input and local
journal, not separate OpenClaw-only policy keys. Shared attribute names do not
normalize tool names or provider-specific argument schemas across clients.

## Outcome Journal

Every governed invocation writes one JSON line to
`<OpenClaw state directory>/kastra/outcomes.jsonl` before returning. This is
normally `~/.openclaw/kastra/outcomes.jsonl`; OpenClaw profiles and
`OPENCLAW_STATE_DIR` are respected. Disabled message governance produces no record.

Records contain a unique ID, timestamp, hook, effective `decision`, explicit
`disposition`, elapsed time, and available OpenClaw run/tool-call/session IDs.
Policy decision/rule IDs and checkpoint ID/status/resolver are retained when
provided. For example, an ALLOW can be `policy_allow`, `unconfigured`,
`evaluate_error`, `hold_approved`, or `hold_expired`. These are not interchangeable.
Heartbeat failures retain a count and available HTTP status; failed cancellation
sets `cancelFailed`. Both produce static operator warnings without error bodies.
A heartbeat only defers the backend's abandonment sweep, so no heartbeat failure
ends the wait: the checkpoint read stays the single authority on the outcome.

The journal excludes tool arguments, message bodies, device credentials, and
arbitrary exception text. It can contain session/channel identifiers and resolver
email addresses: treat it as private audit data. Files are mode 0600 and fsynced
before authorization; four rotated archives of up to 4 MiB each are retained
beside the current file. Export them before rotation when longer retention is
needed.

This is a **local governance-outcome journal**, not proof that the tool executed,
a tamper-evident ledger, or automatic ingestion into the Kastra console.
Correlate its decision/checkpoint IDs with server records and its run/tool-call
IDs with OpenClaw execution records. Missing server IDs alone do not identify a
fail-open bypass: a valid backend decision can also lack audit metadata.

Filesystem writes, fsync, and rotation run asynchronously. Authorization waits
for completion within one second or the remaining hook budget, whichever is
shorter; an unavailable journal fails closed with a static warning. Writes are
queued locally and serialized across processes with a renewable directory lock.
A crashed writer's lock is recoverable after ten seconds without renewal;
calls during that lease may block, but later calls recover automatically.
An interrupted final JSON line is discarded under the lock before appending.
Use a local state filesystem, and do not manually remove a live lock. A plain
file at the lock path is not a lock any writer can hold, so one left behind by
an older build or an interrupted tool is reclaimed automatically once it is past
the same ten-second lease; calls before that still fail closed. When the journal
cannot be written, the operator warning names the underlying cause.

## Development And Tests

Node 22 or newer is required. No Edge login, LLM key, Docker, or live Kastra tenant
is needed for these tests:

```bash
npm ci
npm run check
npm run test:integration
```

`npm run check` type-checks against the real OpenClaw SDK and runs the failure
matrix, input, wire-validation, cancellation, configuration, IPC, and durable
journal tests. `npm run test:integration` builds and packs the plugin, installs
the tarball into a fresh temporary directory, and exercises:

- The packed setup skill and native MCP profile registration on supported hosts, without signing in.
- The actual OpenClaw loader, tool wrapper, and outbound-message hook runner.
- On 2026.11.6, native outbound text delivery to a file-only test channel,
  without a provider account or the durable delivery queue.
- A local fake Kastra HTTP API with synthetic backend-compatible lowercase HOLD
  values, empty optional IDs, HTTP failures, and contradictory responses.
- Two fresh loopback gateway starts and `/tools/invoke`, using an inert sentinel
  tool after the host's readiness check.
- Per-call journal provenance, short operator budgets, and a message HOLD longer
  than the host's default 15 seconds.
- Concurrent journal writers, rotation, and automatic recovery after killing a
  fixture lock owner with SIGKILL.
- On the pinned semantic host, registered check/dispatch and approved/denied/
  expired/pending HOLD flows through the real `/tools/invoke` boundary;
  contradictory responses, outages, conflicting parameter-rewrite hooks, and
  the host's thrown-error/timeout failure behavior.

The suite isolates home/config/state, does not inherit service credentials,
and stops the gateway and removes temporary state on completion.
Dependency installation may access the public npm registry on a cold cache;
the gateway and policy fixtures do not require a live service.
It tests the packaged artifact, not an injected replacement client.
`npm run smoke` and `node scripts/smoke.mjs` run the same no-login suite.
CI tests OpenClaw **2026.6.6**, **2026.9.2**, and **2026.11.6**; an alternate installed host can
be tested with `npm run test:integration -- /path/to/openclaw`.
Semantic qualification runs on **2026.9.2** and **2026.11.6**; 2026.6.6 remains a
deterministic-route compatibility target.

Dependabot checks the upstream OpenClaw package daily and opens a
compatibility PR when a newer stable version is available. Its test-only manifest
is separate from the plugin SDK dependency. PR CI runs the packed plugin on
each stable release between the previous and proposed versions. Reviewers use
the native gateway results to qualify the host with the backend. A passing test
does not automatically change which contracts a deployed backend accepts.

These tests verify plugin/host contracts, not the real Kastra evaluator, approval
UI, or provider-side execution.

## Version & Release

**v0.4.3** is the local candidate. See [CHANGELOG.md](./CHANGELOG.md) for migration
notes and [npm](https://www.npmjs.com/package/@kastra_labs/openclaw) for the
published version. Source changes do not update existing installations.
The Verified release artifact workflow tests the upload tarball itself on
OpenClaw 2026.11.6, inspects its manifest, and requires its version to match
the triggering `v<version>` tag.
Manual branch runs still require packed and source manifests to match.
The candidate is marked `private` to block npm publication. Keep that guard
until native enrollment and provider messaging pass and final-reply observation
is restored or its removal is explicitly approved. After removing the guard,
rebuild and requalify the exact tarball before publishing it.

`.npmrc` disables lifecycle scripts, including `prepack` and `prepublishOnly`.
Always explicitly build and test before packing; do not depend on those hooks.
See [Kastra documentation](https://docs.kastra.ai/edge/openclaw) for platform guides.

## Configuration and public interfaces

The plugin reads the same file as every Edge binary: `KASTRA_CONFIG`,
`$XDG_CONFIG_HOME/kastra/config.toml`, then `~/.kastra/config.toml`. The
pre-release `KASTRA_EDGE_CONFIG` is retired and is a configuration error
whenever it is set; a custom file never falls back to another workspace's
credentials.
TOML sections, literal strings, escapes and comments are parsed using
[smol-toml](https://github.com/squirrelchat/smol-toml). Only top-level keys apply.
Malformed files and non-string supported keys produce a logged configuration
error. The existing unconfigured/failMode behavior is preserved.

Explicit plugin options win over the file. `consoleBaseUrl` falls back to
`console_base_url`; when neither is set, the two hosted API origins derive their
console (`api.kastra.ai` → `app.kastra.ai`, `api.demo.kastra.ai` →
`demo.kastra.ai`) exactly as kastra-edge does, and a custom API host derives
nothing. `admin_console_url` is the admin console and is never used for links. Links use `/approvals?checkpoint=<escaped-id>`.
`apiBaseUrl` / `api_base_url` is a deployment root or reverse-proxy prefix,
without `/api` or `/v1`. Trailing slashes normalize; credentials, queries,
fragments and non-HTTP(S) schemes are rejected before any fetch. An existing
terminal `/v1` is not stripped: correct the config instead of doubling it.

`jurisdiction` is tenant-defined policy vocabulary. The existing `us-east`
default remains; it is not converted to `US` or validated as an ISO-only code.
`default_environment` remains a name and defaults to empty when absent.
`device_handle` is required unless `deviceToken` is supplied. `user_email`
defaults to empty. `api_base_url` defaults to `https://api.kastra.ai`.

If your `kastra-edge help` output lists `install-openclaw`, you can also install
with `kastra-edge install-openclaw --yes` or preview with `--dry-run`. If it lists
`uninstall-openclaw`, remove with `kastra-edge uninstall-openclaw --yes`.
`@kastra_labs/openclaw` is the npm package;
`kastra` remains the host plugin entry ID. These identifiers serve different
purposes and retain existing host configuration and permissions.

An invalid optional console URL disables approval links and logs a warning;
policy evaluation and the configured API failure mode remain active. Invalid API
roots and malformed credentials/configuration retain explicit error handling.
