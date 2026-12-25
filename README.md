# @nucleic-se/agentic

Agentic is a coding assistant and a TypeScript library for building agents.
The CLI and embedded agents share tools, context management, approvals and
durable sessions.

## Run from this checkout

Use Node 22.19 or later. Run these commands from the repository root.
The first command installs dependencies and builds the CLI.

```sh
npm ci
npm run agent -- --help
npm run agent -- --read-only "Which tests cover cancellation?"
```

The default uses your Codex login and `gpt-6-astra`. Choose an available model
with `--model NAME`. For local Ollama, list installed models and use an exact
name from the list.

```sh
npm run agent -- --provider ollama --list-models
npm run agent -- --provider ollama --model gemma4:12b-mlx --read-only "Explain the tests"
```

Omit the prompt to open an interactive session. Use `--workspace PATH` to
choose a project. The installed `agentic` command accepts the same options
as `npm run agent --`.

## Work with a session

- `--read-only` excludes edits and shell execution. Sessions and receipts still persist locally.
- In the default interactive mode, approve changes and shell commands individually.
- `--continue` opens the latest nonempty session with matching settings.
  Use `--resume ID` to choose one. Repeat the workspace, provider, model, tools and budget options.
- `--json` returns one result for scripts. A run that needs approval exits with code 2.

Earlier sessions using the built-in read-only prompt require their original
version to continue. See [session compatibility](docs/cli.md#session-compatibility).

## Embed Agentic

```sh
npm install @nucleic-se/agentic zod
```

Start with [embedding examples](docs/embedding.md) for chat, a coding agent
or a durable worker. The core library supports Node 20.18.1 and later.
For subscription access install `@earendil-works/pi-ai@1.10.0` alongside
Agentic and use Node 22.19 or later. Local Ollama and API keys work independently of Pi.

## Guides

- [Coding harness](docs/cli.md) covers installation, automation, the browser UI, background commands and recovery.
- [Provider access](docs/provider-access.md) covers authentication and model selection.
- [Library guide](docs/library.md) includes composition examples and the API documentation index.
- [Harness design](docs/harness-design.md) explains extension roles and session guarantees.
- [Engineering checks](docs/cli.md#engineering-checks) and [reliability evaluation](docs/reliability-evaluation.md) describe verification.
- [North star](docs/north-star.md) describes the design priorities. Earlier designs, audits and migration notes are in the [archive](docs/archive/).

## License

ISC
