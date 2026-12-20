#!/usr/bin/env node
import { loadSkills } from '../../tools/skills.js';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile, chmod } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { homedir, networkInterfaces } from 'node:os';
import { createDefaultAgent } from '../../runtime/harness/preset.js';
import { startWebUi } from '../../runtime/harness/ui/web.js';
import { startTerminalUi } from '../../runtime/harness/ui/terminal.js';
import { providerOptions } from './provider-options.js';
import { localOllamaModels, selectProvider } from '../../providers/select.js';
import { invocation, attach, runOnce } from './standalone.js';

async function main() {
    const { args, prompt, resume } = await invocation(process.argv.slice(2));
    const value = (name: string, fallback: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
    if (args.includes('--help')) {
        console.log(`Agentic [options] ["prompt"]

--list-models      Show installed Ollama models or the bundled subscription catalog
--output-tokens N  Reserve output within the context budget (Ollama 1024, others 4096)
--print            Print one response (or pipe a prompt on stdin)
--json             One-shot JSON result with session status and usage
--read-only        Exclude workspace mutations and shell commands
--continue         Attach latest matching workspace session
--resume ID        Attach matching session without replay

--workspace PATH   Tool working directory (default cwd)
--data PATH        Local database/token directory (default depends on provider/auth)
--model NAME       Selected provider model (default OpenAI subscription: gpt-6-astra)
--web              Start browser UI
--host ADDRESS     Bind address (default 127.0.0.1; use 0.0.0.0 for Wi-Fi)
--port NUMBER      Web port (default 4317)
--terminal         Attach terminal UI too
--planning         Use planning loop
--memory           Enable workspace notes and explicit recall
--skills PATH      Load explicit skill directory/catalog (optional)

Browser login token is stored in DATA/web-token; subscription credentials stay server-side.

Provider access:
--provider NAME    openai (default), anthropic or ollama
                   Ollama uses an exact local --model and no --auth
--auth MODE        subscription (default) or api-key; never auto-falls back
--model NAME       Explicit model required for API-key authentication
--context-tokens N Explicit working budget required for API providers
--auth-file PATH   Agentic Anthropic credential store, or existing Codex auth file
--login            Sign in to the selected subscription; no model call

API keys: AGENTIC_OPENAI_API_KEY / OPENAI_API_KEY or AGENTIC_ANTHROPIC_API_KEY / ANTHROPIC_API_KEY.`);
        process.exit(0);
    }
    if (args.includes('--list-models')) {
        const provider = value('--provider', 'openai');
        let models: string[];
        if (provider === 'ollama') models = (await localOllamaModels()).map(m => m.name);
        else if (provider === 'openai') models = Object.keys((await import('@earendil-works/pi-ai/providers/openai-codex.models')).OPENAI_CODEX_MODELS);
        else if (provider === 'anthropic') models = Object.keys((await import('@earendil-works/pi-ai/providers/anthropic.models')).ANTHROPIC_MODELS);
        else throw Error('Unknown provider');
        for (const name of models.sort()) console.log(name);
        return;
    }
    const selection = providerOptions(args);
    const anthropicAuth = async () => {
        const [{ createAnthropicSubscriptionAuth }, { FileCredentialStore }] = await Promise.all([
            import('../../providers/anthropic-auth.js'),
            import('../../providers/file-credentials.js'),
        ]);
        return createAnthropicSubscriptionAuth(
            new FileCredentialStore(selection.authFilePath ?? join(homedir(), '.agentic', 'anthropic-auth.json')),
        );
    };
    if (selection.login) {
        if (selection.provider === 'openai') {
            if (selection.authFilePath)
                throw new Error(
                    'Use CODEX_HOME to select the Codex login directory, then pass its auth.json with --auth-file',
                );
            const { spawn } = await import('node:child_process');
            const exitCode = await new Promise<number>((resolve, reject) => {
                const login = spawn('codex', ['login'], { stdio: 'inherit' });
                login.once('error', reject);
                login.once('exit', (code) => resolve(code ?? 1));
            });
            process.exit(exitCode);
        }
        const { createInterface } = await import('node:readline/promises');
        const terminal = createInterface({ input: process.stdin, output: process.stdout });
        const controller = new AbortController();
        const cancel = () => controller.abort(new Error('Login cancelled'));
        terminal.once('SIGINT', cancel);
        try {
            const auth = await anthropicAuth();
            await auth.login({
                signal: controller.signal,
                notify(event) {
                    if (event.type === 'auth_url')
                        console.log(`${event.instructions ?? 'Open this URL to sign in:'}\n${event.url}`);
                    else if (event.type === 'device_code')
                        console.log(`${event.verificationUri}\nCode: ${event.userCode}`);
                    else console.log(event.message);
                },
                prompt: (prompt) =>
                    terminal.question(`${prompt.message} `, { signal: prompt.signal ?? controller.signal }),
            });
            console.log('Anthropic subscription login saved.');
        } finally {
            terminal.close();
        }
        process.exit(0);
    }
    const workspace = resolve(value('--workspace', process.cwd()));
    const legacyOpenAISubscription = selection.provider === 'openai' && selection.auth === 'subscription';
    const defaultData = legacyOpenAISubscription
        ? join(homedir(), '.agentic')
        : join(homedir(), '.agentic', `${selection.provider}-${selection.auth}`);
    const data = resolve(value('--data', defaultData));
    await mkdir(data, { recursive: true, mode: 0o700 });
    const model = selection.model!;
    let provider;
    if (selection.provider === 'ollama') {
        provider = await selectProvider({ provider: 'ollama', auth: 'local', model, numCtx: selection.tokenBudget });
    } else if (selection.auth === 'api-key') {
        provider = await selectProvider({ provider: selection.provider, auth: 'api-key', model });
    } else if (selection.provider === 'anthropic') {
        provider = await selectProvider({
            provider: 'anthropic',
            auth: 'subscription',
            model,
            credentials: (await anthropicAuth()).credentials,
        });
    }
    const options = {
        workspace,
        readOnly: args.includes('--read-only'),
        ...(legacyOpenAISubscription ? { model, authFilePath: selection.authFilePath } : { provider }),
        tokenBudget: selection.tokenBudget,
        outputTokens: selection.outputTokens ?? (selection.provider === 'ollama' ? 1024 : undefined),
        database: join(data, 'sessions.sqlite'),
        planning: args.includes('--planning'),
        memoryDatabase: args.includes('--memory') ? join(data, 'memory.sqlite') : undefined,
        skills: args.includes('--skills')
            ? await loadSkills({ directories: [resolve(value('--skills', ''))] })
            : undefined,
    };
    const { client, sessionId } = resume
        ? await attach(options, args.includes('--resume') ? value('--resume', '') : undefined)
        : { client: await createDefaultAgent(options), sessionId: undefined };
    if (prompt !== undefined) {
        let result;
        try {
            result = await runOnce(client, sessionId ?? (await client.create()).id, prompt);
        } finally {
            await client.close();
        }
        const {status, response, error} = result;
        if (args.includes('--json')) console.log(JSON.stringify(result));
        else if (status === 'completed') console.log(response);
        else console.error(status, result.sessionId, error ?? '');
        process.exitCode = status === 'completed' ? 0 : status === 'blocked' ? 2 : status === 'interrupted' ? 130 : 1;
        return;
    }
    const cleanups: Array<() => void | Promise<void>> = [];
    try {
        if (args.includes('--web')) {
            const tokenPath = join(data, 'web-token');
            let token: string;
            try {
                token = (await readFile(tokenPath, 'utf8')).trim();
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
                token = randomBytes(24).toString('base64url');
                await writeFile(tokenPath, token + '\n', { flag: 'wx', mode: 0o600 });
            }
            await chmod(tokenPath, 0o600);
            const host = value('--host', '127.0.0.1');
            const port = Number(value('--port', '4317'));
            if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid port');
            const ui = await startWebUi(client, { token, host, port });
            cleanups.push(() => ui.close());
            console.log(
                `Agentic web UI: http://127.0.0.1:${port}\nLogin token file: ${tokenPath}\nWorkspace: ${workspace}\nModel: ${model}`,
            );
            if (host === '0.0.0.0') {
                for (const addresses of Object.values(networkInterfaces()))
                    for (const address of addresses ?? []) {
                        if (address.family === 'IPv4' && !address.internal)
                            console.log(`Network address: http://${address.address}:${port}`);
                    }
                console.log(
                    'Wi-Fi mode: use a trusted local network; HTTP is not encrypted. Do not port-forward this server.',
                );
            }
        }
        if (!args.includes('--web') || args.includes('--terminal'))
            cleanups.push(await startTerminalUi(client, { workspace, sessionId,
                model: selection.provider + '/' + model, tokenBudget: selection.tokenBudget }));
        let shuttingDown = false;
        const shutdown = async () => {
            if (shuttingDown) return;
            shuttingDown = true;
            for (const cleanup of cleanups.reverse()) await cleanup();
            await client.close();
        };
        process.once('SIGINT', () => {
            void shutdown().then(() => process.exit(0));
        });
        process.once('SIGTERM', () => {
            void shutdown().then(() => process.exit(0));
        });
    } catch (error) {
        for (const cleanup of cleanups.reverse()) await cleanup();
        await client.close();
        throw error;
    }
}
main().catch((error) => {
    const message =
        error?.code === 'ERR_MODULE_NOT_FOUND' && String(error.message).includes('@earendil-works/pi-ai')
            ? 'Subscription access requires @earendil-works/pi-ai@1.10.0 alongside Agentic. Local Ollama and API keys work without it.'
            : error instanceof Error
              ? error.message
              : String(error);
    const argv = process.argv.slice(2);
    const end = argv.indexOf('--');
    if (argv.slice(0, end === -1 ? undefined : end).includes('--json')) console.log(JSON.stringify({ status: 'failed', error: message }));
    else console.error(message);
    process.exitCode = 1;
});
