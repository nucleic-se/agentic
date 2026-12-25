import { randomUUID } from 'node:crypto';
import type { DefaultAgentOptions } from '../../runtime/harness/preset.js';
import type { SessionClient } from '../../runtime/harness/types.js';
import { compositionFingerprint } from '../../runtime/harness/composition.js';
import { createHarness } from '../../runtime/harness/host.js';

const flags = new Set([
    '--help',
    '--list-models',
    '--web',
    '--terminal',
    '--planning',
    '--memory',
    '--login',
    '--print',
    '--json',
    '--read-only',
    '--continue',
]);
const values = new Set([
    '--data',
    '--workspace',
    '--model',
    '--host',
    '--port',
    '--skills',
    '--provider',
    '--auth',
    '--context-tokens',
    '--output-tokens',
    '--auth-file',
    '--resume',
]);

export async function invocation(argv: string[]) {
    const args: string[] = [];
    let prompt: string | undefined;
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--' || !arg.startsWith('-')) {
            if (arg === '--' && ++i !== argv.length - 1) throw Error('Expected exactly one literal prompt after --');
            if (prompt !== undefined) throw Error('Supply one quoted prompt');
            prompt = argv[i];
            continue;
        }
        if (!flags.has(arg) && !values.has(arg)) throw Error('Unknown option: ' + arg);
        if (args.includes(arg)) throw Error('Repeated option: ' + arg);
        args.push(arg);
        if (values.has(arg)) {
            const value = argv[++i];
            if (!value?.trim() || value.startsWith('--')) throw Error('Missing value for ' + arg);
            args.push(value);
        }
    }
    const has = (key: string) => args.includes(key);
    if (has('--help')) return { args };
    if (has('--list-models')) {
        if (prompt !== undefined || args.length !== (has('--provider') ? 3 : 1))
            throw Error('Use --list-models alone or with --provider');
        return {args};
    }
    const interactive = has('--web') || has('--terminal') || has('--login');
    const once = has('--print') || has('--json') || prompt !== undefined;
    if (once && interactive) throw Error('One-shot input cannot be combined with interactive or login modes');
    if (has('--continue') && has('--resume')) throw Error('Choose --continue or --resume ID');
    const resume = has('--continue') || has('--resume');
    if (resume && (has('--web') || has('--login')))
        throw Error('Session attachment requires terminal or one-shot mode');
    if (has('--read-only') && has('--memory')) throw Error('Writable memory is unavailable in read-only mode');
    if (!has('--web') && (has('--port') || has('--host'))) throw Error('Use --web with --host or --port');
    if (prompt === undefined && !interactive && !process.stdin.isTTY) {
        let input = '';
        process.stdin.setEncoding('utf8');
        for await (const chunk of process.stdin) {
            input += chunk;
            if (input.length > 32000) throw Error('Input exceeds 32000 characters');
        }
        prompt = input;
    }
    if ((once || prompt !== undefined) && (!prompt?.trim() || prompt.length > 32000))
        throw Error('Provide a prompt of 1–32000 characters or pipe it via stdin');
    return { args, prompt, resume };
}

/** Attachment must never invoke resume(), which starts model work. */
export async function attach(options: DefaultAgentOptions, id?: string) {
    const { defaultAgentExtensions } = await import('../../runtime/harness/preset.js');
    const extensions = await defaultAgentExtensions(options);
    const fingerprint = compositionFingerprint(extensions);
    const client = await createHarness().compose({ extensions, limits: options.limits });
    try {
        const selected = id || (await client.list({ limit: 1, continuationFor: fingerprint }))[0]?.id;
        if (selected) {
            const record = await client.get(selected);
            if (record.composition === fingerprint && (id || record.messages.length || record.queue.length))
                return { client, sessionId: record.id };
        }
        throw Error('No matching session for this workspace and configuration');
    } catch (error) {
        await client.close();
        throw error;
    }
}

export async function runOnce(client: SessionClient, id: string, prompt: string) {
    const commandId = randomUUID();
    let blocked = false;
    const stop = () => {
        void client.cancel(id);
    };
    const unsubscribe = client.subscribe((event) => {
        if (event.sessionId === id && event.status === 'waiting' && !blocked) {
            blocked = true;
            stop();
        }
    });
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
        const before = await client.get(id);
        if (before.queue.length || before.approvals.length || before.status !== 'idle')
            throw Error('Session requires interactive review before new input');
        await client.submit(id, prompt, { commandId, metadata: null });
        const record = await client.wait(id);
        const receipt = record.inputReceipts?.find((r) => r.commandId === commandId);
        const status = blocked ? 'blocked' : (receipt?.status ?? 'failed');
        const response = receipt?.response;
        const error = blocked ? 'Approval required. No approval granted.' : record.error;
        return { sessionId: id, status, response, error, sessionUsage: record.usage };
    } finally {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
        unsubscribe();
    }
}
