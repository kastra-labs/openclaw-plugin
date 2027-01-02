# Changelog

## 0.4.3 (unreleased)

- Support separately authorized final replies alongside optional tool receipts on OpenClaw 2026.11.6 for Apple silicon. Upgrade Edge and the backend first. Revoke the old binding and review the new disclosure before enrolling. A new workspace grant is required.

## 0.4.2 (private, unreleased)

- Add separately negotiated v2 tool receipts on OpenClaw 2026.11.6 for `darwin-arm64`. Existing 0.4.1 installations remain v1 only. The new build requires fresh enrollment and does not inherit any reply grants.
- **Final assistant text observation is unavailable in 0.4.2.** Stay on 0.4.1 if required. For upgrades and rollbacks, revoke the previous binding and enroll the installed build again; see [Activity evidence](./README.md#activity-evidence).

## 0.4.1

- Qualify activity observation on OpenClaw 2026.11.6 for `darwin-arm64`: sessions, parent links, lifecycle, tool calls, Gateway user messages and final assistant replies. Observation stays off unless `observeActivity` is enabled and Edge has registered an observation binding for this device; the backend must qualify `0.4.1+openclaw.2026.11.6.darwin-arm64`. Other hosts and platforms are unchanged.

## 0.4.0

- Add an optional `kastra-setup` skill and per-requester Account MCP profile for hosted policy proposals and protected Gateway setup. Installation does not grant account access.
- Require an approved checkpoint and an ALLOW decision to release a Hold. Expired and unresolved Holds block, including legacy timeout allowances. Review Holds and publish policies in the dashboard.

## 0.3.1

- Support semantic tool checks on OpenClaw 2026.11.6 and report the installed host version when registering. The backend must accept that version. Future stable hosts can use the same plugin once their contract is qualified by the connected backend.

## 0.3.0

- Add default-off `semanticChecks` for device-registered tool argument checks on
  OpenClaw 2026.9.2. Require closed failure mode, the 600-second host budget, and
  Kastra as the sole `before_tool_call` handler. Other versions or conflicting
  hooks block instead of weakening the exact-argument contract.
- Require separate server dispatch authorization after check or human approval;
  bind stages to one operation and registration. Bound input and response size,
  block redirects and contradictory replies, and abort in-flight work before the
  host timeout. Record operation/registration IDs without arguments or tokens.
- Add local packed-plugin/native gateway cases for ALLOW, DENY, HOLD, outages,
  ambiguous dispatch, hook conflicts, and the host's error/timeout behavior.
  Tool results and final agent messages are outside this native hook opt-in.

## 0.2.0

### Safety And Compatibility Changes

- Missing device tokens now obey closed mode on both governed surfaces.
- Invalid decision/checkpoint envelopes and contradictory HTTP statuses block
  in all failure modes.
- HOLD timeout enums accept the backend's lowercase spelling, and an absent or
  empty one means DENY as it does on every other client. Empty or missing
  optional correlation metadata does not invalidate an otherwise valid decision.
  HTTP evaluation failures follow failMode; explicit policy DENY still blocks.
- Only a decision envelope Kastra actually wrote can fail closed past failMode.
  An unexpected HTTP status or a body from a proxy or captive portal is a
  transport failure; checkpoint reads still refuse to act on one.
- Reaching the local deadline triggers one final checkpoint read, so an approval
  that lands during the wait is honored rather than discarded. If that read finds
  no decision, the rule's timeout applies only when the review itself has expired;
  a wait cut short by the host budget still denies.
- A rejected heartbeat no longer ends the wait. The heartbeat only defers the
  backend's abandonment sweep, so the checkpoint read stays the sole authority.
- Both hooks register a 600-second budget and respect shorter operator overrides.
  Evaluation, polling, cancellation, and sleeps are bounded; tool abort signals
  propagate to the HTTP client.
- Input above 256 KiB is clipped and flagged with
  `x-kastra-attr-tool-input-truncated` instead of being blocked unevaluated,
  matching the Claude Code and Codex hooks. Values JSON represents exactly —
  including `undefined` properties and `Date` — are governed; only values whose
  own serialization could show policy something the tool will not act on are
  blocked.
- Channel and recipient context use the actual host SDK fields. Authentication
  credentials are no longer copied into the evaluation actor.
- Provider names remain distinct from opaque destinations, and both hooks now
  resolve the channel identically, preferring the host's own requester channel.
  Run/tool-call correlation uses canonical turn-id/tool-use-id attributes.
  Nonempty host configuration wins; empty host config retains the legacy event
  fallback.
- Governed invocations require a private, durable local outcome journal. An
  unwritable journal blocks even in open mode. Provision a writable OpenClaw
  state directory before rollout.
- Journal writes and fsync are asynchronous and bounded. Renewable locks recover
  after crashed writers, ordinary contention is retried, and incomplete trailing
  records are repaired. A plain file left at the lock path is reclaimed once past
  the same lease rather than blocking every later call, the directory is synced
  only when its entry changes, and a blocked journal names its cause.
- The Kastra config file is re-read only when it changes, so a governed call no
  longer parses TOML on the hot path; `kastra-edge login` still takes effect
  without a restart.
- Heartbeat and cancellation failures are surfaced through safe diagnostics;
  permanent heartbeat failures deny, while transient failures can be retried.

### Testing And Operations

- Policy allow, unconfigured bypass, evaluation failure, human approval, and
  timeout allowance have distinct journal dispositions with available correlation.
- Unit/regression tests, real SDK type checking, tarball installation tests,
  real host hook tests, and a no-login loopback gateway suite replace the
  authenticated-only smoke check.
- CI covers OpenClaw 2026.6.6 and 2026.9.2 and produces explicitly built release
  artifacts. Development dependency security updates are included.
- Backend-compatible wire fixtures, delayed final reads, cross-process journal
  crash recovery, and packed-manifest/tag verification have regression coverage.

### Migration

Default evaluation failure mode remains open; use closed mode for mandatory
governance. Configure both hook budgets when supplying explicit overrides.
Rules that relied on truncated inputs may behave differently. Rules with timeout
ALLOW still work after server-confirmed expiry, but no longer release calls on
local interruption. Local outcome records are not uploaded to the Kastra console.
