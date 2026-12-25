# Library guide

## Documentation

| Guide | Description |
|---|---|
| [Getting started](getting-started.md) | Install, first agent, common patterns |
| [State graphs](concepts/graphs.md) | Nodes, edges, routing, parallel fan-out |
| [LLM providers](concepts/providers.md) | Anthropic, OpenAI-compatible, Codex subscription, Ollama |
| [Tool runtimes](concepts/tools.md) | Filesystem, fetch, shell, search, custom tools |
| [Agent kernel](concepts/kernel.md) | Bounded turns, batch preflight, policy, cancellation |
| [Composable harness](harness-design.md) | Extension roles, sessions, execution effects, UI, and current limits |
| [Ivy runtime boundary](ivy-runtime-boundary.md) | Ownership and migration contract for Ivy's future Agentic runtime |
| [Tool policy](concepts/tool-policy.md) | Allow/deny/rewrite/confirm before execution |
| [Memory](concepts/memory.md) | Working, episodic, semantic, procedural memory |
| [Prompt engine](concepts/prompts.md) | Priority-weighted composition under a token budget |
| [Capabilities](concepts/capabilities.md) | Prompt, tools, and lifecycle bundled as a composable unit |
| [Context assembly](concepts/context-assembly.md) | Selecting what the model sees each turn |
| [Pre-built patterns](guides/patterns.md) | ReAct, Plan-Execute, RAG, Reflection, Supervisor, Router, Map-Reduce |
| [Building a custom agent](guides/custom-agent.md) | End-to-end walkthrough |
| [API reference](api-reference.md) | All exported types and classes |

## Assemble your own agent

For a read-only agent without a UI, use the coding preset directly. Both subscription examples require [subscription access](provider-access.md).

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
[subscription and SQLite requirements](cli.md).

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
edit the extension list returned by `await defaultAgentExtensions({ workspace })` rather than adding
a conflicting owner.

The host journals model/tool effects and commits their transcript projections;
custom loops must not append returned responses or tool results again. An
internal model request can use `{ projection: 'none' }` as its second argument.
Extensions are trusted local code, and shell tools are not a filesystem sandbox.
Recovery never automatically repeats tools with unknown outcomes. See the
[architecture and implementation limits](harness-design.md).

## State graph example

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

## Optional capabilities

Use `@nucleic-se/agentic/harness/core` for the empty host, and opt into `/coding`, `/skills`, `/browser`, `/delegation`, or `/harness/terminal` separately. Skills are explicit immutable snapshots; browser tools use a caller-supplied driver with no browser dependency in core. The same tool runtimes can be owned by the local host or Gears. See [optional addons](optional-addons.md) for composition, ownership and examples.
