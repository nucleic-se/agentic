# @nucleic-se/agentic

Agentic is a standalone coding harness and a TypeScript library for composing agents with shared tools, context management, permissions and durable sessions.

Our [north star](docs/north-star.md) defines the shared Agentic/Gears direction:
composable foundations, useful context and simple, maintainable code before feature breadth.

```bash
npm install @nucleic-se/agentic
```

Requires `zod ^4.0.0` as a peer dependency and Node ≥ 20.18.1.

For application integration, start with [embedding Agentic](docs/embedding.md):
chat with your own history, coding with your own provider, or a durable Gears worker.
See [provider access](docs/provider-access.md) to choose local Ollama, OpenAI or Anthropic while retaining Agentic's execution loop.

## Standalone coding harness

From this checkout, run `npm ci` and `npm run agent -- --help`. To try the
executable in a separate directory, run `npm pack` here, install the resulting
tarball with `npm install /path/to/agentic.tgz` there and use `npx --no-install agentic`.
The examples below assume the installed binary is on PATH. Use Node 22.19+
for subscription access and install `@earendil-works/pi-ai@1.10.0` alongside
the package for that mode. Local Ollama and API keys work without Pi.

```bash
agentic --provider ollama --list-models
agentic --provider ollama --model gemma4:12b-mlx --read-only "Explain the tests"
agentic --read-only --print "Review the changes described in README.md"
echo "Which tests cover cancellation?" | agentic --read-only --json
agentic --read-only --continue "Which case is missing?"
agentic --resume SESSION_ID
```

Use `--list-models` with `--provider ollama` for installed local models or
with OpenAI or Anthropic for the bundled subscription catalog. Catalog entries
do not establish account access. Choose a model with `--model NAME` at startup.
The terminal shows the configured model. Use `/status` for pending operations,
last reported model input and cache reads, and cumulative session usage.

A quoted prompt or piped input runs once. Use `-- "literal prompt"` to send
one argument starting with a dash. Set `--output-tokens N` to reserve a smaller
or larger response inside the working budget. Too small a reserve may truncate
answers or tool calls. The default is 1,024 for local Ollama and 4,096 otherwise.
Use `--terminal` for interactive
line commands on redirected stdin. Unknown or repeated options fail.
`--read-only` removes workspace edits and command execution, and cannot be
combined with writable memory. Sessions and receipts still persist locally.
Review tool permissions before using the coding harness on an untrusted repository.

One-shot text prints the final answer. `--json` returns one object with
`status`, plus `sessionId`, `response`, `error` and cumulative `sessionUsage`
when available. Completed runs exit 0. An approval request cancels the run
without granting it and returns `blocked` (exit 2). Interruption exits 130.
Other failures exit 1. Review blocked or interrupted work interactively.
Cancellation does not undo earlier effects.

`--continue` selects the latest nonempty session with the same workspace and
composition. `--resume ID` attaches a specific matching session. Repeat the
same provider, model, tools and budget options. Neither flag replays work.
With a new prompt, only idle sessions without pending input or approvals
accept a one-shot continuation. Use separate data directories for separate
accounts. Configuration matching does not authenticate a user.

### Engineering checks

```bash
npm run eval:engineering
npm run eval:engineering -- --local gemma4:12b-mlx
```

The offline run uses scripted model replies, real tools and disposable SQLite
sessions. The optional local run grades exact file-backed diagnosis and a
single approved patch against a fixed expected file. It rejects every other
mutation and never runs generated code. The interruption case always uses
scripted replies to check that replay after reopening does not append twice.
A rejected proposal fails the strict score even if the final file is right.
`toolBytes` measures serialized definitions per request. It is not token usage.
Timings include provider startup when applicable.

## Composable harness and reference agent

The harness is an empty extension host with explicit `store`,
`loop`, `context`, `provider`, `tools`, and `policy` roles. Constructing the host
performs no initialization. The reference agent supplies these roles and can
attach a terminal UI, browser UI, or your own `SessionClient` consumer.

From this checkout:

```bash
npm install
npm run build
npm run agent -- --workspace /absolute/path/to/project
```

The reference agent uses your existing local Codex subscription authentication
(`$CODEX_HOME/auth.json`, otherwise `~/.codex/auth.json`). No API key is needed.
Its default model is `gpt-6-astra`; this configuration was verified with a live
subscription request during development. Use `--model NAME` or `AGENTIC_MODEL`
to select another model available to your account. Credentials remain on the host.

Sessions persist in `~/.agentic/sessions.sqlite`; change the directory with
`--data /absolute/path`. For the durable demo, use Node 22.13+ or a later release
with `node:sqlite` enabled. Older supported Node versions need a compatible,
separately installed `better-sqlite3`; it is loaded only when built-in SQLite is
unavailable. The base library and in-memory harness retain Node 20.18.1 support.
See [Node's SQLite version history](https://nodejs.org/api/sqlite.html).

Terminal commands are `/new [title]`, `/sessions`, `/resume SESSION_ID`, `/fork`,
`/cancel`, `/approve APPROVAL_ID y|n`, and `/quit`. Ordinary input during a run
steers the agent at its next safe boundary. Read tools are allowed; file mutations
and shell commands require approval. `--planning` selects a separate planning
model operation before the conversational loop. `/quit` detaches the terminal;
UI detachment is not cancellation.

### Browser and phone on the same Wi-Fi

```bash
npm run agent:web -- --workspace /absolute/path/to/project --host 0.0.0.0
```

Open the printed **Network address** on a phone connected to the same trusted
Wi-Fi. Read the login token from `~/.agentic/web-token` (or `DATA/web-token` when
using `--data`) and enter it in the browser. Keep the host computer awake and
the agent process running. The default port is 4317; use `--port` to change it.
The server uses local HTTP: do not port-forward it or expose it to the public
internet. Omitting `--host 0.0.0.0` restricts access to localhost. Add `--terminal`
to attach both UIs to the same running host; do not start a second process against
the same database.

### Assemble your own agent

For a read-only agent without a UI, use the reference preset directly:

```ts
import { randomUUID } from 'node:crypto';
import { createDefaultAgent } from '@nucleic-se/agentic/coding';

const client = await createDefaultAgent({
  workspace: process.cwd(),
  database: './sessions.sqlite',
  model: 'gpt-5.6-sol',
  reasoningEffort: 'medium',
  readOnly: true,
});
try {
  const session = await client.create();
  await client.submit(session.id, 'Explain this project’s entry point.', {
    commandId: randomUUID(),
  });
  const result = await client.wait(session.id);
  if (result.status !== 'idle') throw new Error(result.error ?? result.status);
  console.log(result.messages.findLast(message => message.role === 'assistant')?.content ?? '');
} finally {
  await client.close();
}
```

`readOnly` excludes edits and shell execution from the toolset. Reasoning effort
defaults to `low`; selecting another effort changes the composition identity,
so use that same configuration when continuing its saved sessions. See the
subscription and SQLite requirements above and below.

For the subscription backend below, install `@earendil-works/pi-ai@1.10.0`
and use Node >=22.19. The core remains independent of this optional backend.

```ts
import {
  createHarness, MemorySessionStore, conversationalLoop,
  fullHistoryContext, codingToolRuntime, defaultCodingPolicy,
} from '@nucleic-se/agentic/harness';
import { SubscriptionProvider } from '@nucleic-se/agentic/providers/subscription';
import { terminalUiExtension } from '@nucleic-se/agentic/harness/terminal';

const client = await createHarness().compose({
  extensions: [
    {
      id: 'my.agent', version: '1.0.0', apiVersion: 1,
      roles: {
        store: () => new MemorySessionStore(),
        loop: () => conversationalLoop({ maxTurns: 20 }),
        context: () => fullHistoryContext('Inspect, implement, and verify changes.'),
        provider: () => new SubscriptionProvider({ model: 'gpt-6-astra' }),
        tools: () => codingToolRuntime(process.cwd()),
        policy: () => defaultCodingPolicy(),
      },
    },
    terminalUiExtension(),
  ],
});
// When the application shuts down:
// await client.close();
```

Each role can live in its own extension. Duplicate owners and missing roles fail
before factories run. Replace `MemorySessionStore` with
`createSqliteSessionStore(path)` from `@nucleic-se/agentic/harness/sqlite` for
durability. `createDefaultAgent({ workspace, database })` supplies the reference
composition; omit `database` for ephemeral sessions. To replace a preset role,
edit the extension list returned by `await defaultAgentExtensions()` rather than adding
a conflicting owner.

The host journals model/tool effects and commits their transcript projections;
custom loops must not append returned responses or tool results again. An
internal model request can use `{ projection: 'none' }` as its second argument.
Extensions are trusted local code, and shell tools are not a filesystem sandbox.
Recovery never automatically repeats tools with unknown outcomes. See the
[architecture and implementation limits](docs/harness-design.md).

---

## Quick start

```ts
import { StateGraphBuilder, LlmGraphNode, END } from '@nucleic-se/agentic/runtime';
import { AnthropicProvider } from '@nucleic-se/agentic/providers/subscription';

type State = { topic: string; summary: string };

const llm = new AnthropicProvider({ apiKey: process.env.ANTHROPIC_API_KEY!, model: 'claude-sonnet-4-6' });

const engine = new StateGraphBuilder<State>()
  .addNode(new LlmGraphNode<State>({
    id: 'summarize',
    provider: llm,
    prompt: (s) => ({ instructions: 'Summarize in one sentence.', text: s.topic }),
    outputKey: 'summary',
  }))
  .setEntry('summarize')
  .addEdge('summarize', END)
  .build();

const { state } = await engine.run({ topic: 'Quantum entanglement', summary: '' });
console.log(state.summary);
```

---

## Documentation

| Guide | Description |
|---|---|
| [Getting started](docs/getting-started.md) | Install, first agent, common patterns |
| [State graphs](docs/concepts/graphs.md) | Nodes, edges, routing, parallel fan-out |
| [LLM providers](docs/concepts/providers.md) | Anthropic, OpenAI-compatible, Codex subscription, Ollama |
| [Tool runtimes](docs/concepts/tools.md) | Filesystem, fetch, shell, search, custom tools |
| [Agent kernel](docs/concepts/kernel.md) | Bounded turns, batch preflight, policy, cancellation |
| [Composable harness](docs/harness-design.md) | Extension roles, sessions, execution effects, UI, and current limits |
| [Ivy runtime boundary](docs/ivy-runtime-boundary.md) | Ownership and migration contract for Ivy's future Agentic runtime |
| [Tool policy](docs/concepts/tool-policy.md) | Allow/deny/rewrite/confirm before execution |
| [Memory](docs/concepts/memory.md) | Working, episodic, semantic, procedural memory |
| [Prompt engine](docs/concepts/prompts.md) | Priority-weighted composition under a token budget |
| [Capabilities](docs/concepts/capabilities.md) | Prompt, tools, and lifecycle bundled as a composable unit |
| [Context assembly](docs/concepts/context-assembly.md) | Selecting what the model sees each turn |
| [Pre-built patterns](docs/guides/patterns.md) | ReAct, Plan-Execute, RAG, Reflection, Supervisor, Router, Map-Reduce |
| [Building a custom agent](docs/guides/custom-agent.md) | End-to-end walkthrough |
| [API reference](docs/api-reference.md) | All exported types and classes |

---

## Current surface

Recent additions:

- `IPackRegistry` / `PackRegistry` replace the old capability-registry naming for pack wiring
- `RuntimeSchema<T>` keeps provider JSON Schema and runtime validation together
- `ToolRuntimeAdapter` validates and dispatches `ITool[]`; policy stays in the kernel
- `runAgentKernel` provides a public alpha turn loop with whole-batch preflight
- `AgentContextAssembler` now uses grouped, compress-before-drop conversation pruning
- `ICapability<TState>` / `ICapabilityLifecycle<TState>` define the minimal Wave 2 capability contract
- `PlanningCapability`, `BudgetHintCapability`, and `EmptyResponseCapability` ship as concrete default capabilities
- `createRouterAgent` and `createMapReduceAgent` add lightweight routing and fan-out/fan-in graph patterns

---

## Package structure

| Entry point | Contents |
|---|---|
| `@nucleic-se/agentic` | Core contracts, runtimes, patterns, and basic tool adapters |
| `@nucleic-se/agentic/contracts` | Core interfaces, shared protocol errors and constants |
| `@nucleic-se/agentic/runtime` | Concrete implementations |
| `@nucleic-se/agentic/context` | Stateless context selection, contribution and budget primitives |
| `@nucleic-se/agentic/execution` | Model operations, tool batches and atomic journal transitions |
| `@nucleic-se/agentic/kernel` | Narrow kernel and budgeted context composition surface |
| `@nucleic-se/agentic/harness` | Empty extension host, session client, strategies, reference preset |
| `@nucleic-se/agentic/harness/sqlite` | Optional durable SQLite session adapter |
| `@nucleic-se/agentic/harness/terminal` | Detachable terminal UI extension |
| `@nucleic-se/agentic/harness/web` | Authenticated local/LAN browser UI extension |
| `@nucleic-se/agentic/llm` | Narrow provider/message/tool-definition protocols |
| `@nucleic-se/agentic/tool-runtime` | Narrow executable tool-runtime protocols |
| `@nucleic-se/agentic/agent-contracts` | Kernel records, events, plans, and failures |
| `@nucleic-se/agentic/tool-policy` | Tool policy and confirmation-decision protocols |
| `@nucleic-se/agentic/patterns` | Pre-built agent workflows |
| `@nucleic-se/agentic/tools` | Tool runtime implementations |
| `@nucleic-se/agentic/providers` | LLM provider implementations |

See [Composing primitives](docs/composing-primitives.md) for the shared execution and context architecture, a standalone example, and alpha migration notes.

The latest [alpha API migration](docs/alpha-api-migration.md) covers budget-aware builders, atomic context groups, immutable pipelines and operation recovery.

---

## License

ISC

### Optional capabilities

Use `@nucleic-se/agentic/harness/core` for the empty host, and opt into `/coding`, `/skills`, `/browser`, `/delegation`, or `/harness/terminal` separately. Skills are explicit immutable snapshots; browser tools use a caller-supplied driver with no browser dependency in core. The same tool runtimes can be owned by the local host or Gears. See [optional addons](docs/optional-addons.md) for composition, ownership and examples.

### Long commands in the coding harness

`codingToolRuntime` starts shell commands under a child supervisor. `shell_run`
waits briefly (`yield_after_ms`, default 1000) and returns `data.processId` with
`status: running` when work continues. Use `shell_poll` for bounded live output and
`shell_wait` to sleep until completion without model calls or a default wait deadline, `shell_list` to rediscover handles, and `shell_cancel` to request
explicit cancellation. A running result confirms launch acceptance, not successful
command completion. Poll before starting dependent work or reporting completion.

The former `timeout_ms` argument is a deprecated wait alias; it no longer kills
commands. Conflicting wait aliases are rejected. There is no implicit execution
deadline. Optional `execution_timeout_ms` explicitly kills the process group at its
deadline. Cancellation or nonzero exit may leave earlier effects; neither implies
rollback. Successful polling reports the observed command state even when it failed.

Configure private `processDirectory` and `outputDirectory` outside a shared workspace
for durable records. `processOwner` is a host-owned logical scope; absent that,
`ToolCallOptions.sessionId` owns handles. Stable session/call identities deduplicate
launches and reject changed execution arguments. Never take these identities from
model arguments. A transcript handoff can retain the same logical owner. These API
ownership checks do not isolate agents with arbitrary shell access under one OS user.

A supervisor survives its calling Node process exiting. A systemd cgroup stop,
machine restart, or supervisor crash can terminate supervision; retained records
then report unknown and must not be automatically relaunched. A detached child
is not a separate system service. Commands with retained running/unknown receipts
must block deployment/drain acceptance. A lost harness completion receipt can be
reconciled from the exact persisted session/call launch record, without claiming
the command's intended effects succeeded. Historical unknown operations without
this receipt contract require separate inspection. Hosts with sandboxed execution
must retain their sandbox path rather than use this unsandboxed supervisor.

Harness run time, model-call, response, tool-call and batch limits are optional;
none is imposed when omitted. Explicit limits pause safe work with retained input
receipts and history. Resume deliberately; unknown tool effects still require
reconciliation and are never replayed automatically. Context capacity remains a
separate physical model constraint.

Operator recovery can inspect a process with `inspectShellProcess` and record
termination with `resolveShellProcess` while host admission is fenced. Resolution
requires matching request/receipt hashes and absent supervisor, command and process
group identities. It preserves the raw receipt, records external effects as
unresolved, and never creates a successful exit code. Missing identities are refused.

### Isolating uncertain tool outcomes

The session driver defaults to blocking continuation after an unknown tool outcome.
Always-on hosts can compose with `unknownToolOutcomes: 'isolate'` to accept new
inputs in the same session while retaining all earlier operations and receipts.
The failed turn stops; it is never automatically resumed. Exact repeats of an
unknown tool's name and validated arguments are denied before dispatch, including
policy rewrites. Unknown operations without arguments fence that tool name.
Current authorization still governs every other call.

Hosts must keep uncertainty visible and instruct agents to avoid work that depends
on it. Argument equality cannot detect semantically equivalent commands, alternate
tools or dependencies between effects. This mode is an explicit host choice, not
a proof that every new action is independent. Fork, history replacement, maintenance
and direct resume remain blocked until evidence-based reconciliation; a newer safe
paused run may be explicitly continued. Resolving an operation retains its original
receipt and journals the verified outcome.
