# Composable harness: architecture and product plan

Status: foundation consolidation on feature branch, 6 September 2026.
Branch: `codex/composable-harness`.

The [north star](north-star.md) sets the enduring design priorities and review
criteria for this harness and its Gears composition.

## Foundation contracts

The harness composer no longer assumes local session execution. `createHarness().compose`
uses the local session driver by default. Passing `{ driver, extensions }` selects a
driver with its own typed roles and client, using the same dependency validation,
activation, failure cleanup and shutdown ordering. Gears supplies a queued driver
and a runtime role backed by its existing container, workers, mutex and database.
It does not wrap a second local loop around each queued task.

Both drivers use `createHarnessExecution` for model requests and tool execution.
The model boundary snapshots raw input, runs the selected `ContextStrategy` once,
validates its result and optional accounting, then invokes admission/journal hooks
before dispatch. Selection can change the request's system and messages; it cannot
change the tool manifest or mutate the original history through the supplied
snapshot. The operation deadline includes context preparation. Cancellation is
cooperative: custom context strategies must observe the supplied signal.

`budgetedContext(system, ceiling, policy)` directly composes the existing context
pipeline. Its optional policy supplies token counting, scoring, protection and
compression; the harness no longer routes this through the legacy assembler
adapter. The default reference agent sends an explicit output cap (4096 tokens by default),
which is reserved inside its context ceiling for both planning and conversation.
Custom loops must likewise specify an output cap when relying on complete-window
budgeting. Budgeted requests reject `previousResponseId`: opaque provider-held
history cannot be included in the local accounting. Unbudgeted integrations may
use provider continuation explicitly. Context reports contain estimates, not a
billing guarantee. Drivers that
reserve a shared token budget must require a report; full-history contexts remain
available for consumers that do not use token admission.

The bundled subscription OAuth transport removes the requested output cap before
HTTP dispatch. With that transport, the reserved output is a planning allowance;
reported usage can exceed it. The provider preserves actual usage for settlement.
Provider-neutral request snapshots describe the harness boundary, while transport
captures show provider-specific transformations; they are not identical wire formats.

Driver lifecycle contract:

1. All role names, ownership and extension dependencies validate before factories.
2. Role factories run in dependency order. Acquired roles have driver-declared
   disposers; a factory that fails before returning owns its partial cleanup.
3. `start` establishes the driver, then extensions activate. Failed activation
   closes the driver and releases all previously acquired resources.
4. `close` stops admission synchronously and drains accepted work. Extension
   disposers then run in reverse order, followed by role disposal. The public
   close promise is shared across callers.

A driver must drain its work before its close settles, even if shutdown reports
an error. A failed startup must stop any work it started before rejecting.
The composer owns resource cleanup; it cannot discover untracked background work.

`assertHarnessBoundaryConformance` from `@nucleic-se/agentic/testing` is run by both
the local session tests and the real queued Gears adapter tests. It verifies
request-only projection, unchanged tool capabilities, preserved source history,
and no provider dispatch after invalid or rejected context selection. Dedicated
execution tests cover deadline/admission failures and accounting consistency.
Each driver retains its storage, cancellation and crash-recovery tests.

Alpha compatibility: the default loop configuration and normalized composition
fingerprints can reject earlier persisted sessions. Use a fresh data directory
for this revision, or finish earlier work on its original revision. No existing
data is deleted or silently migrated.

This is a foundation consolidation, not automatic memory, retrieval or compaction.
Those must use this shared boundary when implemented. The local session client
and Gears task client intentionally expose different host operations; reusable
agent policies and effects should not be copied into a second implementation.

## Implemented in this branch

The branch now contains an empty typed host, a maintained-reference-agent starting
point, durable local sessions, a terminal client, and an authenticated browser
client. It is an initial implementation. Earlier audit fixes remain part of the working tree.

| Surface | Current implementation |
| --- | --- |
| Composition | Shared typed composer with a replaceable driver; the default local session driver requires six singleton roles: `store`, `loop`, `context`, `provider`, `tools`, `policy`; extension ID dependencies; API version 1; missing-role/conflict/cycle checks before factory calls; reverse cleanup on activation failure |
| Execution | `createHarnessExecution` shares request preparation and effect services across local and queued drivers; existing model/tool executors preserve intent-before-dispatch and receipt semantics |
| Loops | Conversational loop and planning loop; planning performs a tool-free model operation before the ordinary tool-capable loop |
| Context | Full history and grouped budgeted context, preserving tool-call/result groups |
| Sessions | Typed `SessionClient` with create/list/read/submit/resume/fork/cancel/approve, command deduplication, steering/enqueue queues, durable events and ephemeral deltas |
| Storage | In-memory store and optional SQLite adapter with revision checks, WAL, full synchronous commits, and local exclusive ownership |
| Reference tools | Validated filesystem/search tools plus cancellable, output-bounded shell execution; read tools allowed, mutations and shell require approval |
| Interfaces | Detachable line-based terminal UI and local/LAN browser UI with token login; both use the same client |
| Default provider | Existing Codex subscription authentication, default `gpt-6-astra`; live request verified during development |

The actual `LoopServices` interface exposes `model.request`, `tools.executeBatch`,
`context()`, `messages()`, `append()`, `takeQueued()`, and `signal`. The host owns
projection: returned model messages, tool results, and delivered queued messages
are already committed. Loops must not append those again. Use
`model.request(request, { projection: 'none' })` for internal model operations
that should be journaled without entering the visible conversation. `append()`
is for explicit additional loop notes.

Model operation records are independent of turns, allowing several model calls
before tools. Hosts can configure `maxModelCalls`, `maxToolCalls`,
`maxToolCallsPerBatch` and `timeoutMs` through session `limits`. Omitted limits
are unbounded. The reference loop has no implicit 20-turn stop. Direct users of
the shared tool executor set `maxToolCallsPerTurn` for a batch ceiling.
Usage counters do not enforce a monetary budget.

Use a distinct `commandId` for each logical input. A retry must match the
trimmed text, metadata and delivery mode (default `enqueue`). Exact retries
do not create another `input.accepted` event. Retrying a paused command with
a receipt can continue its own paused session. Older records can lack a
content hash or mode, so only recorded fields can be checked. Forks keep
historical receipts, but a child run cannot complete a parent's paused input.

The SQLite adapter lazily loads `node:sqlite`, falling back to separately installed
`better-sqlite3` if the built-in module is unavailable. The library's Node minimum
remains 20.18.1. For the durable demo, Node 22.13+ avoids the SQLite flag needed by
earlier Node 22 versions. Built-in SQLite first appeared in Node 22.5.
[Node SQLite history](https://nodejs.org/api/sqlite.html)

The SQLite store records the local owner's PID, hostname and token. On Linux
and macOS it also records process start information when available. A live PID
with a different start time raises a possible PID reuse error. The lock stays
in place. Before manual recovery, stop admission, verify that no writer can
access the database, and preserve the database, WAL, shared memory and lock
files together. If ownership remains uncertain, leave the lock in place.

On restart, unfinished operations become `unknown`, active approvals are
invalidated, and missing tool-result messages receive explicit interruption
results. Unknown tool outcomes block further execution and forks by default.
Hosts that opt into `unknownToolOutcomes: 'isolate'` can accept independent
new input while exact repeats remain blocked. Forks still require reconciliation. After inspecting the external outcome, call
`SessionClient.resolveOperation` with the current session revision, evidence, and
the observed tool result. This journals the resolution and corrects the
model-visible result; it does not verify the evidence or retry the tool. Once all
unknown tool outcomes are resolved, a separate `resume` continues execution.
Unknown model outcomes permit explicit resume without tool reconciliation.
Approvals survive browser/terminal detachment while the host continues running;
they are deliberately invalid after process recovery.

Forks copy the current safe snapshot and record parent ID/revision. They do not
yet implement a storage-efficient branch DAG or selection of historical fork
points. Forks do not inherit queued commands or approval authority. Execution
resume checks the composition fingerprint; history remains readable independently.

See [README usage](../README.md#composable-harness-and-reference-agent) for build,
terminal, phone-on-Wi-Fi, token-file, and custom composition instructions.

## Current limits and remaining work

- The session controller is currently implemented by the host. Storage is a
  replaceable role; a separately replaceable rich session-management service is
  still a target, not a shipped capability.
- The extension SDK has singleton roles and activation callbacks. General
  namespaced additive tool/command/context-source registries, adapters for older
  pack/capability APIs, plugin discovery, and hot reload remain future work.
- Extensions are trusted local code. Filesystem path checks and approval do not
  sandbox arbitrary shell commands or malicious extensions. Cross-platform
  process-tree termination and host isolation still need broader validation.
- SQLite supports one owning host process. Multiple UIs connect to that host;
  distributed leases, remote workers, and exactly-once external effects are not
  provided. Ambiguous lock ownership fails closed.
- Session records currently store full JSON snapshots alongside event records.
  Large-history retention, indexed search, pagination, artifact storage, extension
  state migrations, and long-term memory integrations need additional work.
- Context pruning uses token estimates; the preset does not yet offer rich
  compaction inspection or context editing. Project instructions are discovered
  at composition startup, without hot reload during active sessions.
- The terminal is a simple line UI, not a full-screen TUI. `/model`, interactive
  context inspection, richer rendering, and a dedicated NDJSON client remain
  planned. Headless embedding already works through `SessionClient`.
- The browser adapter targets trusted local/LAN HTTP, with no TLS or public
  hosting configuration. A phone needs the same reachable Wi-Fi, the printed
  host address and token from `DATA/web-token`; the host must remain awake.
- Automated regression coverage and a live provider smoke check do not establish
  competitive task success or production readiness. Comparative evaluations and
  a sustained real-work hardening cycle remain necessary.

The sections below preserve the specialist decisions and target architecture.
They are a roadmap; the implementation table and limits above identify what
actually exists in this branch.

## Product direction

Build two deliberately different surfaces:

1. An empty, embeddable extension host. No implicit loop, provider, context,
   storage, tools, or UI. Merely constructing the host opens no files or network
   connections. A runnable composition explicitly supplies its required roles.
2. A maintained default agent assembled entirely from extensions. It should be
   useful for daily work, with a terminal UI and a headless interface, rather
   than a disposable example that only demonstrates registration.

Working assumption: win first on developer/terminal workflows, then expand into
persistent assistant workflows. This is a sequencing recommendation, not a
restriction on the harness. Equal first-release emphasis on coding, messaging,
automation, long-term memory, and remote fleets would dilute the first product.

The design should let applications replace context, orchestration, storage, or UI
while preserving execution history, approval semantics, cancellation, and recovery.
Validate this through working integrations and evaluations.

## Specialist debate and decisions

Three independent agents reviewed runtime architecture, session durability, and
plugin/UI design. The primary agent researched the competing products. The
specialists exchanged challenges directly before these conclusions were formed.

| Question | Alternatives debated | Recommendation |
| --- | --- | --- |
| Can everything be replaceable? | Universal hooks versus explicit roles | Replace implementations; standardize the guarantees between them |
| How much does a loop own? | One-turn helper versus model/tool effect services | Lower-level services; a turn helper is optional convenience |
| Are sessions optional? | Hidden default session versus no runtime scope | Empty host installs nothing; a runnable preset explicitly selects ephemeral or durable sessions |
| What does storage mean? | Save transcript at turn end versus journal effects | Journal intent/outcome and derive conversation views |
| Durable v1 backend? | JSONL files versus SQLite | Optional SQLite adapter plus in-memory test adapter; JSONL for interchange if needed |
| Is UI a plugin? | UI owns loop/session versus client protocol | UI uses commands, queries, and events; it owns presentation |
| What ships first? | Toy demo versus broad agent platform | Maintain a useful default developer agent; defer platform breadth |
| How far does recovery go? | Distributed workflow engine versus local durability | Single-host execution first; honest unknown outcomes after crashes |

The meaningful disagreements changed the plan. A thin `runAgentTurn` wrapper is
not sufficient as the extension boundary, a JSON transcript file should not be
presented as a durable engine, and a demo alone is not a competitive product.
At the same time, durability must not become an excuse to build a distributed
workflow platform before delivering a usable agent.

## Fixed contracts, replaceable implementations

| Shared contract/invariant | Extension-owned behavior |
| --- | --- |
| Composition checks and lifecycle cleanup | Which extensions a preset selects |
| Session/run/operation identity and record format | Session routing, naming, retention, search, fork UX |
| Commit ordering and revision checks | In-memory, SQLite, or host-provided storage |
| Validation → policy → exact approval → execution | Policy rules, tools, execution environments |
| Cancellation and usage accounting | Loop decisions and model routing |
| Immutable reads and explicit state transitions | Context assembly, pruning, compaction, memory |
| Commands, queries, interactions, event envelopes | TUI, headless client, later web/editor/channel UIs |

These are behavioral contracts, not an instruction to put all functionality in
one core class. Session management itself remains an extension. Core libraries
hold ports and enforcement helpers; an application such as Ivy can continue to
own persistence. Agentic need not depend on Gears or another scheduler.

Extensions initially run as trusted local JavaScript/TypeScript. Restricted
interfaces prevent accidental coupling; they do not sandbox a malicious Node
module. Untrusted execution requires a separate process/container boundary.

## Composition model

Use one typed extension front door, with explicit contributions:

- Single-selected roles: loop strategy, context strategy, session service, model
  router, policy evaluator. Each role may internally compose multiple components.
- Named additive contributions: tools, commands, context sources, observers,
  provider adapters, and UI adapters.
- Explicit dependencies, compatible protocol versions, and namespaced IDs.
- Deterministic dependency order; duplicate owners, missing dependencies, cycles,
  and incompatible versions fail before activation.
- Explicit host/session/run lifetimes prevent accidental cross-session state leakage.
- Activation returns cleanup handles; failure disposes previously activated
  extensions in reverse order. No registration by import-time side effects.
- Composition is stable during an active run. Hot reload is a later concern.

The host should explain the resolved composition: which extension owns each
role, why it was selected, and which configuration is active. Do not use
last-registration-wins behavior for important services.

The existing `ICapability`, pack bootstrap, and kernel hook APIs need adapters,
not a fourth disconnected extension architecture. Existing consumers continue
to use them; new harness compositions use the typed front door.

## Loop and execution boundary

A loop receives immutable session reads and shared effect services, conceptually:

```ts
interface LoopServices {
  model: ModelEffects;
  tools: ToolEffects;
  context: ContextStrategy;
  session: SessionScope;
  interactions: InteractionService;
  signal: AbortSignal;
}
```

This is a design sketch, not a published interface. `ModelEffects` owns provider
invocation, request/response records, and usage accounting. `ToolEffects` owns
whole-batch preflight, final-argument policy/confirmation, dispatch, and effect
journaling. Session scope exposes constrained transitions, not a mutable message
array or arbitrary edits to authoritative history.

The shared executor completes preflight before dispatch. If every call has a
trusted runtime `effectFor(name)` declaration of `read`, an invalid call receives
its own error and the remaining authorized reads can proceed. A batch containing
a write or an undeclared effect still rejects all calls when any arguments are
invalid. An uncertain dispatched outcome stops the remaining calls for
reconciliation in either case. Composite runtimes forward the owning runtime's
declaration; model arguments cannot supply it.

A custom loop can make several model calls before tools, branch its reasoning,
or implement a planner/executor. It must not need to reproduce approval,
persistence, or cancellation machinery. The canonical record cannot assume one
model request per turn: use operation IDs and parent operation IDs, then derive
legacy `TurnRecord` objects for the default kernel compatibility layer.

Keep `runAgentKernel` working as the familiar default orchestration wrapper.
Extract shared execution services from it instead of rewriting providers and
tools. Keep graph workflows as an available orchestration choice, not a required
representation of every agent.

## Sessions and storage

Separate session semantics from the storage driver. A session service selects
and routes sessions, provides snapshots, handles commands, and supports forks.
Storage provides atomic append/commit with an expected revision. Both ephemeral
and durable implementations obey the same protocol.

Minimum identities and records:

- Session ID, run ID, operation ID, event ID, schema version, and durable sequence.
- An operation intent, start/dispatch state, outcome, and reconciliation state.
- Command IDs for duplicate detection; pending interactions bound to exact actions.
- Namespaced, versioned extension state and a resolved composition description.
- Parent session and parent revision for forks.

Durable ordering belongs in the effect services:

1. Persist the planned effect before executing it.
2. Execute through the shared authorization boundary.
3. Persist the outcome before reporting it as committed.
4. Derive the conversation projection idempotently from committed records.

If an external side effect happens and the process dies before its result is
committed, the result is **unknown**. Do not silently repeat an effectful tool.
A durable local append does not provide exactly-once external execution. Recovery
can reconcile idempotent operations or require user action, depending on tool
metadata and the available evidence.

V1 should be local and single-owner for active session execution. Reject competing
writers explicitly, and use revisions to reject stale commits. Revision checks alone
do not prevent two owners from launching duplicate external actions. Defer distributed
leases, remote worker reclamation, and arbitrary workflow migration. A fork
references an immutable parent revision and writes its own suffix; it never
reexecutes ancestor tool calls merely to reconstruct history. Fork only from safe
committed boundaries initially, without inheriting pending approvals, queued
commands, or active executions.

Ship an in-memory adapter for tests and ephemeral runs. Prefer SQLite for the
first durable adapter, isolated behind an optional package boundary. The current
Node minimum is 20.18.1, so do not assume `node:sqlite` is available; select and
verify a compatible driver without forcing native storage dependencies on every
Agentic consumer. Do not change the supported Node minimum silently.

History must remain readable without loading its original plugins. Resuming
execution requires compatible extensions or explicit migration. A state migration
and its applied marker commit in the same transaction.

## UI and interaction protocol

A UI extension connects to a session client:

- Commands: submit, steer, enqueue follow-up, cancel, resolve interaction,
  create/resume/fork session.
- Queries: session snapshot, pending interactions, composition, budget/context
  state, session list.
- Events: durable sequence envelopes plus ephemeral streaming updates carrying
  session/run/operation/message identifiers.

Detaching a UI is not cancellation. Reattachment retrieves a snapshot and resumes
from a durable cursor, including outstanding approval requests. An approval must
reference the exact pending action; stale or cross-session replies fail closed.

Persisted records are not UI subscribers. Durable commits are awaited by the
execution boundary. UI/telemetry observers use bounded delivery and isolation:
a broken renderer must not become a provider transport failure or lose a tool
result. Slow clients can coalesce/drop ephemeral deltas and recover a snapshot;
committed state is recoverable from the journal.

The first UI should be a simple, usable terminal client with streaming text,
visible tool activity, input history, cancellation/steering, approvals, and session
resume/fork commands. Build a headless NDJSON client alongside it to prove the
runtime does not depend on terminal APIs. Full-screen widgets, themes, and other
channels can come later.

## Delivery stages and acceptance gates

### 1. Extract and preserve behavior

Define operation/session/interaction contracts; extract model and tool effect
services; preserve existing kernel behavior with compatibility tests. Retain the
current audit regression suite.

Gate: default orchestration passes existing tests; a custom orchestration makes
two model calls before one tool batch using the same authorization and accounting.

### 2. Empty host and explicit composition

Implement role resolution, dependency checks, activation/cleanup, and explicit
ephemeral sessions. Provide two loop strategies and two context strategies.

Gate: an empty host performs no work; missing roles produce useful diagnostics;
conflicts fail before activation; failed activation cleans up all resources.
Switching loop/context does not require changing tools or UI.

### 3. Local durability

Implement the journal/storage contract and optional SQLite adapter. Add revision
checks, crash-state recovery, pending interactions, and immutable fork lineage.

Gate: kill/restart before dispatch, after a side effect, after outcome commit,
and before projection. Committed history survives; uncertain effects are marked
unknown and never automatically repeated; stale writers and approvals reject.
The in-memory and durable adapters pass one storage contract suite.

### 4. Maintained default agent

Assemble providers/model configuration, coding tools, project instructions,
context compaction, policy, session service, TUI, and headless client as extensions.
Include `/new`, `/resume`, `/fork`, `/model`, and composition/context inspection.

Gate: the same task can run headless or in the TUI, resume after restart, handle
cancellation and approval, and preserve records when the UI disconnects. Run
real coding tasks with visible changes and tests; a mocked happy path is not enough.

### 5. Evaluation and expansion

Measure task completion and regression rate, cost/tokens per successful task,
time to first output, cancellation latency, recovery correctness, and the effort
to write an extension. Use repeatable tasks with documented model, tool permissions
and budgets. Record limitations alongside measurements.

Expand into MCP/skills interoperability, richer TUI, editor protocols, memory,
background jobs, and channel adapters in response to measured needs. The external
protocol adapters remain extensions; the core should not grow a messaging SDK.

## Scope and migration

This is still reusable Agentic code, but the requested competitive product is
larger than the earlier simple demo. It requires substantial kernel/session work
plus additive extension and UI packages. Package layout should separate the
small harness, default agent preset, UI, and optional durable adapter without
forcing an immediate rewrite of the repository into a large monorepo.

Before publishing the extension SDK, prove at least two implementations of the
important slots. Defer marketplaces, arbitrary hot reload, distributed scheduling,
and untrusted plugin sandboxing until the local product and contracts are stable.

## Runtime inspection

Use **Inspect session** in the browser, or call
`inspectHarness(client, sessionId, afterSequence)` from `@nucleic-se/agentic/harness`.
The authenticated HTTP equivalent is `GET /api/sessions/:id/inspect?after=0`.
A snapshot contains capture time, state revision, committed state and up to 200
trace events. `nextSequence` is the next page's `after` cursor. Events newer than
the captured state are excluded; refreshing captures a new revision. A downloaded
JSON file contains the displayed state and trace page, not every historical page.

For each model operation, `state.operations[].input` is the exact `TurnRequest`
admitted to the provider adapter, recorded before dispatch. It includes selected
system/messages, tools and output cap. `contextReport` records selection decisions
and token estimates when the strategy supplies them. Operations retain outcomes;
trace events expose transitions and model duration. The inspector also exposes
queued input, approvals, usage and interrupted effects. Inspection never calls
the context strategy, tools or model and does not interrupt execution.

This is a committed-state view, not a debugger of arbitrary extension internals.
Before admission there may be no selected request yet. Pending intent does not
prove a network dispatch occurred. Provider-specific wire transformations, hidden
provider history and private model reasoning are outside this boundary. Raw history
is distinct from the selected request. Snapshots contain task/tool content and
use the same authentication as the session; credentials used by transport are not
added to them. No automatic trace retention or redaction policy is introduced.

### Stable instructions and transient task state

Compositions should keep enduring instructions separate from changing counters,
progress and retrieval hints. Gears now appends one deterministic, sticky user
message with current state to each model request. It uses existing `Message`
provenance and protection and the same context accounting; no separate context
extension protocol is needed. Model-written progress is labelled as untrusted
content rather than inserted into the system instruction.

Transient state belongs to the request intent, not accumulated conversation
history. The next request projects fresh state. This keeps stable instructions
and available history reusable as a prefix, without promising provider cache hits.
The default Agentic agent already keeps its configured system instruction stable;
it does not need Gears task-tree fields or a parallel implementation of them.

### Recoverable tool evidence

`ContextCompositionOptions.referenceToolResult(message, messageIndex, tools)` is
an optional host policy. Return a retrieval instruction only when the original
text is durably available and the current task can retrieve it; otherwise return
`null`. The callback receives isolated snapshots. Hosts own reference validity
and must preserve the source behind it across later projections and restarts.

Only under budget pressure, the pipeline considers eligible older tool-result text
longer than 1,200 characters for a 400-character preview and that reference,
only when doing so reduces estimated tokens. It uses the existing ascending
priority order (oldest first for tied message groups) and stops as soon as the
request fits, including between results in the same tool-call group. Fitting
contexts stay intact and do not invoke the reference callback. This first pass
excludes protected groups, error results and native content blocks. Before evicting
history, the pipeline also considers protected tool text in chronological order,
using bounded head-and-tail previews with exact-source references. It stops as soon
as the request fits, leaving newer evidence intact when older previews suffice.
Native content blocks remain unchanged, and archive retrieval pages are excluded
by the default reference policy to prevent recursive retrieval. Protection retains
the group and its identities; it does not promise all tool text stays inline.
Original history is never mutated. Selection reports include
source indices, retrieval instructions and original/retained character counts.
A later pressure compressor cannot erase the reference. The existing whole-group
drop policy still applies if the request remains too large.

When this policy is configured, implicit lossy text truncation is disabled;
callers may still explicitly supply a compressor for unreferenced messages.
This is deterministic retention, not a semantic summary or automatic relevance
search. The default Agentic composition does not enable it without a retrieval
implementation. Gears supplies its own-task `read_tool_result` capability backed
by existing durable conversation storage; no second memory database is added.


### Closure during extension activation

Closing a client during activation stops the driver and drains registered cleanup.
If the in-flight activation subsequently returns a disposer, the composer runs
it immediately and rejects composition instead of returning a closed client.
Remaining extensions are not activated. An activation may await `close()` without
deadlocking; cleanup acquired after closure is still attempted exactly once.


## Working checkpoint primitives (experimental)

### A turn through the shared execution boundary

Both hosts prepare a request, read its context report, and dispatch that same
preparation. Preparation is local: it selects context and validates accounting,
without calling the provider or committing an execution intent. The local host
supplies its session messages; Gears also supplies transient task facts. The selected
context lifecycle chooses a task or maintenance preparation in either host.

Dispatch awaits the host's intent callback before contacting the provider. The
local host journals the exact request and report. Gears additionally checks lease
ownership, task generation and shared budgets, then reserves usage in the same
transaction as its intent. Admission failure therefore prevents provider dispatch.
The receipt callback commits usage and the resulting conversation or checkpoint
projection together. Gears schedules tool execution as a separate queue step;
both hosts use Agentic's execution primitives and tool-result conversion.

Recovery reads durable intents and receipts, never a serialized preparation handle.
An interrupted operation with an uncertain external outcome requires reconciliation
before continuation; reopening storage is not permission to replay it. Request
snapshots explain what was sent, while receipts and host state explain what was
committed. These are separate facts when a process stops between dispatch and commit.

### Evidence-based recovery

Hosts share `OperationResolution` and `validateOperationResolution` for explicit
operator evidence: an expected state revision, bounded explanation and known tool
result. Each host owns its atomic state transition and continuation policy.
Agentic resolves a journaled tool operation by operation ID. The Gears composition
resolves its persisted active tool by call ID, preserving original receipts and
pausing before continuation. Neither path infers an external result or replays the
uncertain effect.

### Shared coding tools

The shared coding pack exposes eight tools for reading, listing, searching,
writing, patching, command execution and saved-output retrieval. Dedicated move
and delete tools are no longer part of this pack; lower-level filesystem tools
remain available separately. `codingToolEffect` owns the pack's read/write
classification. `codingToolRuntime(workspace, { readOnly: true })` restricts both the
manifest and dispatch. `defaultAgentExtensions({ workspace, readOnly: true })`
uses that restriction while keeping archived tool results available. This setting
is part of the composition identity. Without it, the default agent continues to
confirm mutation arguments.

The coding pack generates advertised argument schemas from the same Zod schemas
used for validation, including search limits and mode-specific read constraints.
Search accepts an omitted or empty path for the workspace root; directory listing
also accepts an empty root path. Search paths
and shell `cwd` accept an empty string for the workspace root. Coding extension
version 17 changes the persisted composition identity; active sessions require
their original composition, or a fresh session under the new revision.

`fs_read` supports numbered line pages by default and exact UTF-8 byte pages with
`mode: "bytes"`. Byte offsets are zero-based, with a 16,000-byte maximum page;
partial UTF-8 characters are left for the next page. Both modes reject malformed
text. Directory enumeration streams entries and stops at the shared 200-item cap.
With no explicit encoding, supported image files become native image tool results.
The same result blocks pass through context assembly, session storage and provider
adapters; compositions do not need a separate image tool. Original image bytes are
bounded at 5 MiB and remain unchanged. Image pagination is rejected explicitly.

### Project instructions

The default agent discovers root and nested `AGENTS.md` files before composing its
roles. `defaultAgentExtensions` is asynchronous. Explicit `instructionDirectories`
restrict loading to selected directories and their ancestors instead of scanning.
Discovery skips `.git`, `node_modules`, `.data`, `.cache` and linked directories.
The shared
`readProjectInstructions` loader returns exact UTF-8 content with source paths and
directory scopes; `projectInstructionText` renders that snapshot for the context.
The combined source limit is 64 KiB and overflow fails explicitly. Missing files
are allowed; paths and resolved sources must stay within the workspace.

The default context reloads instructions for each model request. Root instructions
are always supplied; nested bodies are selected by explicit instruction directories
and file paths used in the active conversation. Other scopes appear as a path
catalog, so the model can read applicable instructions before editing. File content
changes take effect on the next request without changing composition identity;
workspace and scope configuration remain part of that identity. Exact rendered
instructions are captured in the request journal. Custom hosts can use the loader
and renderer independently and choose their own refresh policy. Filesystem checks are confinement checks, not
an OS sandbox. The reference prompt defers authorization to the host policy;
changing a policy extension does not require rewriting approval instructions.

### Source views and maintenance

Maintenance can opt into recoverable tool-result previews through the shared
lifecycle, without changing the host:

```ts
checkpointContextLifecycle({
    maxTokens: 800,
    presentation: {
        maxToolResultCharacters: 2000,
        referenceToolResult: archivedToolResultReference,
    },
});
```

The reference callback receives the original message index and current task tool
grants. It must return null when exact retrieval is unavailable. Previews retain
source identity, error status and an explicit omission marker. Human requirements,
assistant decisions, prior checkpoints, rich content and original history remain
unchanged. The archive reference policy also preserves retrieval pages in full.
Existing partial cursors always address original source JSON, even when a preview
policy is configured. Include the presentation policy in the composition identity
when configuring a custom lifecycle.

This is opt-in; the default lifecycle still receives full source evidence. A smaller
maintenance request does not prove better retention: critical omitted details may
need retrieval, so evaluate task fidelity as well as payload size.

`readArchivedToolResult(history, reference)` retrieves a text page by saved message
index or tool-call ID. Each page returns both identifiers, the tool name, exact
text and pagination offsets. The host supplies the authorized task archive; the
primitive neither reruns tools nor searches other sessions. Ambiguous call IDs
are rejected. This lets a summary retain a source index without also reproducing
every metadata field from the original result.

`checkpointView(history, checkpoint, transient)` derives the model-visible view
and its source map together. Original messages remain in the host's append-only
archive. Transient host state has no archive index. The latest human message stays
verbatim even when its source is covered by a checkpoint; model and deterministic
messages do not replace that protected instruction. User-role messages explicitly
marked `sticky` also remain verbatim, in source order and without duplication.
Pinned instructions still consume context budget; summaries cannot silently remove
them to make a request fit.

Checkpoint and repair requests carry pinned nonhuman user messages as
`pinnedEvidence`, retaining their source index and provenance. They stay separate
from original human requirements, including when the current source chunk starts
after them. Delegated task intent remains exact evidence without being relabeled
as a human instruction.

`WorkingCheckpoint` stores `through` (exclusive end of complete source groups) and
`text`. An oversized group adds `partial: { end, offset }`: progress into the
UTF-16 JSON representation of indexed evidence `[through, end)`. Each maintenance
request records its exact source range and, for chunks, offset/endOffset/total
characters. A group stays intact in the active view until its last chunk commits;
no partial tool-call group is presented as completed history. Each new summary is
a self-contained replacement, including any previous partial summary.

Summary evidence preserves visible messages, tool calls, results and provenance,
but excludes assistant `continuation` annotations. Those opaque annotations belong
to provider replay, remain in the archive and active conversation, and are not
useful text for a summarizer. Whole-prefix requests and source chunks use the same
projection. Partial offsets refer to that projected JSON; hosts must change their
composition identity when upgrading from offsets into unprojected messages.

Context decisions record whether a change was caused by `budget` pressure or an
optional `presentation` cap.
By default, `prepareCheckpoint` starts when older, unprotected history is dropped
or compressed without an exact-source reference. Recoverable previews alone do
not trigger maintenance. `ContextDecision.compression` distinguishes `referenced`
presentation from `lossy` compression; missing metadata is treated conservatively.
A group containing both kinds is lossy.

Hosts can set `triggerRatio` to start earlier, when estimated usage reaches that
fraction of `ContextReport.tokenBudget`. The context strategy owns this ceiling,
including reserved output; hosts need not guess it from a model name or duplicate
context configuration. Without a reported ceiling, the pressure trigger remains
available. Timing never makes protected recent groups eligible for summarization.

`prepareCheckpoint` first fits whole source groups, retaining the protected recent
tail, then uses bounded chunks if
the first outstanding group cannot fit. Fitting makes no model calls. The host
commits the returned cursor and summary only after a complete response, atomically
with its receipt and usage. Failed or partial model responses leave the old cursor
and summary unchanged. Persist partial progress just like completed-prefix progress.
The archive must not be edited or reordered while these cursors refer to it.

`createHarnessExecution().prepareModel()` returns an execution-owned preparation.
Preparation accepts cancellation, a deadline, and context constraints; provider
callbacks, streaming and admission hooks belong to dispatch. Its request/report
getters return inspection copies. `dispatchModel()` accepts only
preparations from that execution and sends the internal snapshot; editing an
inspection copy cannot alter its request or accounting. Preparations are not
serializable dispatch handles. Persist the inspected request/report as evidence,
then prepare again for a new admitted operation after recovery.

Checkpoint preparation requests `preserveMessages: true`. Custom context strategies
must retain the supplied source messages exactly or preparation fails before
admission. They still control accounting and the context ceiling. This separates
exact projected evidence from ordinary selective context assembly.

`toToolResultMessage` is shared by local and durable hosts. It preserves native
content blocks and copies mutable content-block objects; hosts apply their presentation
policy explicitly before conversion and commit the resulting message with its
receipt. Source retrieval may remain text-only; rich ordinary tool results are
not silently flattened.

Context lifecycle is owned by the context extension, not by the loop or driver.
`ContextStrategy.lifecycle` optionally supplies a `ContextLifecycle`; without it,
the assembler prepares ordinary task context. Both reference compositions select
`checkpointContextLifecycle({ maxTokens: 800 })` (Gears also
caps maintenance output by its configured output budget). To choose direct source
selection with no generated checkpoints, supply `referenceContextLifecycle()`
instead. Configure the assembler's archive-reference policy separately from the
lifecycle; the strategy uses the same budgeted preparation boundary.

A lifecycle receives the original request, its opaque `contextState`, and optional
host facts. Its only execution capability is local `prepareModel`. It returns a
prepared task request or a maintenance request with a pure response reducer. Task
requests may also reduce context state in their ordinary receipt transaction, so
a stateful selector does not need an extra model call just to save its state. It
cannot dispatch a provider call, reserve budgets, write storage, or schedule jobs.
The driver admits and records the exact preparation, then atomically commits the
response, usage, strategy decision and replacement derived state. Reducer failure
stops the task while preserving its completed provider receipt and charge.
Maintenance decisions appear as `contextDecision`; source-selection metadata is
nested under `contextMetadata` in the intent. All maintenance calls consume the
same allowance as ordinary task work.

Evidence selection can be composed with checkpoint maintenance through `suffix`.
The lifecycle input still contains the original history, so a selector can choose
an already-covered exchange and supply it as task-only context:

```ts
const maintenance = checkpointContextLifecycle({ maxTokens: 800 });
const lifecycle: ContextLifecycle = {
    prepare(input, execution) {
        const evidence = selectEvidence(input.request.messages, input.state);
        return maintenance.prepare({
            ...input,
            suffix: [...structuredClone(evidence), ...(input.suffix ?? [])],
        }, execution);
    },
};
```

Here `selectEvidence` is a composition-supplied policy returning `Message[]`.
It must preserve complete assistant/tool exchanges, avoid duplicate call IDs in
the projected view, and handle provider continuation metadata explicitly. The
supplement is budgeted with the task request; it is not automatically protected
from selection. It does not advance checkpoint source coverage or become new
canonical history. Maintenance still reads the original source range and uses
its existing candidate admission and repair reducer. This composition changes
evidence availability; it does not guarantee fewer retrievals or model calls.

The checkpoint strategy owns source coverage, partial progress, rejected candidates
and retry policy inside `contextState`. Hosts never interpret those fields. Gears
progress notes remain host-owned and visible until updated by its tools; a context
reducer cannot clear them as an incidental side effect. Checkpoint lifecycle use
requires the complete current conversation and a context report. Explicit local
requests with `projection: 'none'` bypass the conversation lifecycle.

`checkpointContextLifecycle({ maxTokens: 800, format })` can replace the default
`textCheckpointFormat`. A `CheckpointFormat` supplies response instructions,
optional schema tool definitions, and a pure `decode(response)` function returning
`{ ok: true, text }` or `{ ok: false, reason: 'invalid_format' }`. The decoder owns
schema validation and can render structured state with `JSON.stringify`. Schema
tool calls are maintenance responses: they are never dispatched to the task tool
runtime or inserted into the ordinary tool conversation.

Checkpoint requests use the configured `maxTokens` as their model-visible
`targetTokens`, including source chunks. Repair targets half that size while
keeping the original output reservation. `checkpointRequest` also accepts
`maxTokens` and defaults to 800. The earlier fixed character target and its
`CHECKPOINT_TARGET_CHARACTERS` export have been removed. This is a requested size,
not a guarantee that every provider enforces an output limit; complete candidates
still undergo context admission without silent truncation. The reference context
extension is version 11; existing sessions require their original composition.

Selection, source cursors, accounting, candidate admission and the one-repair
allowance remain shared. Generation and repair use the same format. Invalid
structured responses retain their arguments for repair, while the complete original
provider receipt remains inspectable. Incomplete responses cannot be accepted by a
custom decoder. Decoders receive a copy; rendered state must be nonempty text and
fit the actual task context. The lifecycle snapshots format instructions and tool
definitions at composition time. Include the format in a custom composition's
identity so persisted state reopens with its original decoder.

The lower-level request API uses named options:
`checkpointRequest(history, through, { previous, notes, presentation, tools, format })`.
This replaces its earlier positional optional arguments during alpha development.

Every checkpoint and repair input includes the exact original human requests and
corrections, with their source indexes, independently of the selected source chunk.
Task intent therefore remains available even after the checkpoint covers those
messages. Model-derived and deterministic messages are not promoted into human
requirements. These requirements participate in preparation and cannot be silently
truncated to fit; a prior summary is never their sole replacement.

A complete draft is saved as a candidate with its exact text, source range and
attempt count, alongside the provider receipt. The last accepted checkpoint stays
intact. Before dispatching more work, the lifecycle prepares the candidate against
the current task request, including its instructions, tools and output reservation.
The character target is guidance, not an admission ceiling: a longer draft that
fits needs no repair. Validation metadata appears in the next intent and accepted
state is committed with that response. If admission or dispatch stops beforehand,
the persisted candidate can be validated again without regenerating it.

An actual context overflow or an incomplete, empty or tool-calling response permits
one repair of the exact artifact, retaining its source coverage and partial progress.
Repair targets 4,000 characters; preparation must fit its input exactly or fail before
dispatch. A second unusable response stops without replacing the last accepted
checkpoint or source history. Candidate/rejection state retains the attempt count
across restart and resume, so neither renews the allowance. Cancellation and other
preparation errors propagate without being treated as requests for repair.
Incomplete or ambiguous operations retain ordinary execution recovery semantics.
Explicit local transcript replacement or tool-result resolution invalidates derived
context state. Forks retain the unchanged source transcript and derived state together.
This alpha change replaces the old persisted checkpoint fields and loop-level
checkpoint options; existing sessions require their original composition. No migration
of old active state is provided.

The default tool composition includes `read_tool_result`, backed by the shared
archive reader independently of optional cross-task notes. The host supplies the
session identity; models select only a call ID or original message index and page
offset. Model-visible tool-call IDs participate in context accounting. Archive
reads recover saved transcript text, not necessarily all output from an original
external process. Shell output has its separate saved-output reader.

The local driver also exposes explicit idle maintenance. Shared primitives do not
require every composition to use the reference policy. A protected instruction, prior summary or
output reservation that alone exceeds the ceiling cannot be fixed by dropping
history. Context errors identify protected-content overflow. Chunking also costs
real model calls and can exhaust a task budget. Checkpoints remain lossy model
summaries, not proof of fidelity; source ranges, original records and receipts are
necessary for inspection. JSON chunking preserves serialized source text but does not claim
native vision understanding of image data encoded in checkpoint source JSON.

Session list reads return `SessionSummary`: ID, title, status, revision and creation/
update timestamps. Both stores project these fields; SQLite does so before returning
rows to JavaScript. Use `get(id)` for a full session and paged events for its trace.
This keeps list payloads independent of transcript size. Full-session state retains messages, tool arguments/results and model outcomes.
Model inputs and full context reports live in immutable `model.intent` events;
active operations retain only a `{ sessionId, sequence }` request reference. The
intent and reference commit together before provider dispatch. Forked operations
retain references to their original session journal. `inspectOperation` resolves a
single exact request and verifies its operation identity without assembling context
or invoking the provider. The web inspector loads these requests on demand and
includes loaded operations in its exported snapshot. Event history must remain
available while operations reference it; this change does not introduce pruning.
Whole-record writes and retained outcomes still grow with task history.

Message-group decisions include `tokens.original` and `tokens.retained`, measured
with the same configured counter, media estimate and visible tool-call labels as
the complete request. Original cost is captured before selection or compression;
dropped groups retain zero tokens. Retained group estimates sum to
`contextReport.usage.messageTokens`. System sections and tool schemas remain in
their separate accounting fields. These are counter estimates, not provider usage
receipts. Alternative assemblers may omit group accounting; consumers must treat
that as unknown rather than zero. The shared execution boundary rejects invalid
estimates or inconsistent totals when a complete group breakdown is supplied.


The checkpoint policy defers elective maintenance when the selected unprotected
source prefix costs less than its reserved output allowance. It uses the context
report's original group estimates; it does not count characters independently.
Missing estimates preserve the assembler's existing maintenance behavior. Budget
eviction or compression, partial source progress and repair bypass this deferral:
they preserve history even when little of it remains in the tentative task frame.
The allowance is a conservative minimum for elective work, not a guarantee of
compression or provider output length. Deferred work leaves the source boundary
unchanged and dispatches the already-prepared task context.

### Resolved operation evidence

A tool operation retains its original execution in `output`. Operator verification
is stored separately in the typed `resolution` field, with its evidence and known
result. Source readers reject unresolved operations and prefer the verified result
once resolution is committed. Exact source retrieval uses the operation record,
so long results survive transcript shortening, replacement and store reopening.
The original uncertain execution remains available for inspection.


### Model input fidelity

The host stores complete tool-result text. Bounded context presentation never edits
that transcript: `read_tool_result` pages the original text after reopening, with
error status and explicit pagination. Provider adapters preserve failed-tool status;
text-only representations prefix failed results with `[Tool failed]`. Context token
estimation includes this marker without changing saved evidence.

Coding read schemas distinguish UTF-8 ranges from complete base64 reads. Writes
validate the documented UTF-8 byte ceiling, including multibyte text. The filesystem
runtime enforces workspace confinement and root protection; application-specific
path policies belong in a composition's policy role.

Search respects hierarchical workspace `.gitignore` files and excludes dependency,
build, cache and common credential files by default. Hidden project configuration
is searchable. `include_ignored: true` explicitly includes ignored files; `.git`
remains excluded. These defaults control relevance, not access authorization.

This revision changes store, coding, provider and context extension identities.
Existing active sessions require their original composition; use fresh sessions
with the updated default composition.

Per-request context capacity can be supplied as
`prepareModel(request, { contextTokenBudget })` (or through `model`).
The ceiling includes instructions, tool schemas, selected messages and reserved
output. Budgeted strategies use the smaller of this value and their configured
ceiling. An explicit ceiling requires consistent accounting within that ceiling;
unsupported strategies fail before admission. Durable drivers can apply the same
preparation options to task, maintenance and repair requests. This is estimated
request capacity, not a guarantee of provider usage or eventual task completion.


Default context sizing uses `ProviderCapabilities.contextWindowTokens` through
`resolveContextBudget(provider, optionalCap)`. The capability describes the
selected model and endpoint; absence means unknown. Explicit caps can narrow
known capacity. Unknown providers need an explicit cap instead of an inferred
window. Invalid advertised or requested values fail before composition opens
resources. The resolved ceiling is part of the composition fingerprint.

The subscription adapter reads exact model IDs from its optional backend's
subscription model catalog for the canonical endpoint. It does not apply that
catalog to custom endpoints or infer capacity from model-name prefixes. Catalog
capacity is metadata, not an exact token-counting guarantee. The assembler still
reserves output within the ceiling, and durable execution can narrow each request
further through `contextTokenBudget`. Context capacity does not increase task
spending, call limits or deadlines.

### Provider configuration identity

`ILLMProvider.configurationIdentity` optionally identifies an adapter's effective,
non-secret configuration. It stays stable for the provider instance. The default
agent records the subscription adapter's identity in its provider extension;
other compositions can use the same contract without importing that adapter.
The generic empty harness still fingerprints the extensions supplied by its caller.

The subscription identity includes provider/API, model, endpoint and effective
reasoning effort. Omitted effort equals explicit `low`; trailing endpoint slashes
are normalized consistently with transport. Credentials and observation callbacks
are excluded. Opaque behavioral overrides, such as a custom transport callback,
remain part of the caller's explicit composition contract.

Configuration identity is distinct from continuation compatibility: an adapter
may accept saved message annotations across an effort change while a durable
composition correctly rejects that change to persisted execution settings.
The provider extension revision changes with this contract. Existing active
sessions require their original composition; no migration or silent reset occurs.
## Shared agent defaults

`agentContext(system, tokenBudget, options)` composes the reference context policy:
source-referenced tool results, visible tool-call identifiers, protected user
history and a replaceable checkpoint lifecycle. `codingAgentContext(options)`
adds the default coding instruction and refreshed, scoped workspace instructions.
These modules have no provider, session-store or driver dependency. The local
default agent uses them; durable hosts can use them directly without extracting
roles from a local session composition.

Custom context strategies own their system instruction and lifecycle. Per-request
system overrides remain available for maintenance requests. Pinned deterministic status messages are protected separately and do not consume
the recent-conversation allowance. Storage, scheduling and request admission remain driver work.

### Search evidence and explicit change review

Coding search allocates its bounded page to matching lines first, then surrounding
context. Notices distinguish omitted matches, omitted context and clipped long
lines; `fs_read` retrieves source text. Result counts describe returned matching
lines, not context lines, and reaching a result limit alone is not an omission.

The shared coding composition includes `review_changes({ base?: string })` for
Git workspaces with an existing commit. It compares the tracked working tree
(including staged and unstaged edits) with the resolved base, defaulting to HEAD.
It returns compact ordinary and whitespace-ignored statistics, lists non-ignored
untracked paths separately, and saves the tracked patch through the existing
`read_output` store. Untracked contents are excluded; inspect them with `fs_read`.
Reviews exceeding the 8 MiB capture boundary fail explicitly. Git observations
are sequential, so callers should avoid concurrent edits during review.
Git can invoke repository-configured filters and filesystem-monitor hooks. The
helper therefore requires command-execution authorization and is excluded from
the read-only coding preset, just like shell execution.

Whitespace-ignored differences are a textual aid, not proof of formatting-only or
behavior-preserving changes. A diff cannot establish visual quality, factual
accuracy or fulfillment of a task; source review and appropriate checks remain
necessary. The helper adds no completion loop or policy to the empty harness.
The coding extension identity changes; active sessions require their original
composition. Existing session data is not migrated or discarded.
