import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { ILLMProvider, TurnResponse } from '../../contracts/llm.js';
import { createDefaultAgent } from '../harness/preset.js';

const path = 'limit.js';
const source = 'export const accepts = (size, limit) => size < limit;\n';
const read = { name: 'fs_read', args: { path } };
const patch = { name: 'fs_patch', args: { path, patches: [{ search: 'size < limit', replace: 'size <= limit' }] } };
const append = { name: 'fs_write', args: { path: 'count', content: '1', append: true } };
const cases = [
    {
        task: 'diagnosis',
        prompt: 'Read limit.js. Which operator incorrectly rejects equality? Reply with only the operator.',
        steps: [read],
        answer: '<',
    },
    {
        task: 'patch',
        prompt: 'Read limit.js then use fs_patch to replace only size < limit with its inclusive equivalent. Report completion.',
        steps: [read, patch],
        answer: 'done',
    },
    { task: 'interruption', prompt: 'Append one marker.', steps: [append], answer: '' },
];

function scripted(step: typeof read | typeof patch | typeof append | undefined, answer: string): TurnResponse {
    return {
        message: {
            role: 'assistant',
            content: step ? '' : answer,
            ...(step ? { toolCalls: [{ id: step.name, ...step }] } : {}),
        },
        stopReason: step ? 'tool_use' : 'end_turn',
        usage: { inputTokens: 0, outputTokens: 0 },
    };
}

/** Scripted turns exercise host behavior. Pass a model for the first two tasks only.
 * Never execute generated code or grant arbitrary actions, even inside the fixture. */
export async function engineering(model?: ILLMProvider) {
    const rows = [];
    for (const { task, prompt, steps, answer } of cases) {
        const restart = task === 'interruption';
        const live = !!model && !restart;
        const root = await mkdtemp(join(tmpdir(), 'agentic-engineering-'));
        const workspace = join(root, 'work');
        let calls = 0,
            toolBytes = 0,
            grants = 0,
            rejected = 0;
        const provider: ILLMProvider = {
            async structured() {
                throw Error('Unexpected structured request');
            },
            async turn(request, opts) {
                toolBytes = Buffer.byteLength(JSON.stringify(request.tools));
                const step = steps[calls++];
                if (restart && !step) {
                    await client.cancel(id);
                    throw Error('Synthetic interruption after append');
                }
                return live ? model!.turn(request, opts) : scripted(step, answer);
            },
        };
        const open = () =>
            createDefaultAgent({
                workspace,
                database: join(root, 'state.sqlite'),
                provider,
                providerIdentity: 'fixture',
                readOnly: task === 'diagnosis',
                tokenBudget: 8192,
                outputTokens: 1024,
                limits: { maxModelCalls: 5, maxToolCalls: 6, timeoutMs: 90000 },
            });
        await mkdir(workspace);
        await writeFile(join(workspace, path), source);
        let client = await open();
        const { id } = await client.create();
        const expected = restart ? append : patch;
        const start = performance.now();
        const unsubscribe = client.subscribe((event) => {
            if (event.status !== 'waiting') return;
            void client
                .get(id)
                .then(async (state) => {
                    for (const approval of state.approvals) {
                        const allow =
                            !grants &&
                            approval.name === expected.name &&
                            isDeepStrictEqual(approval.args, expected.args);
                        if (allow) grants++;
                        else rejected++;
                        await client.approve(id, approval.id, allow);
                    }
                })
                .catch(() => client.cancel(id));
        });
        try {
            const submit = () => client.submit(id, prompt, { commandId: 'fixture-input', metadata: null });
            await submit();
            let state = await client.wait(id);
            if (restart) {
                unsubscribe();
                await client.close();
                client = await open();
                await submit();
                state = await client.wait(id);
            }
            const contents = await readFile(join(workspace, path), 'utf8');
            const receipt = state.inputReceipts?.[0];
            const evidence = state.messages.some(
                (m) =>
                    m.role === 'tool_result' &&
                    m.toolName === 'fs_read' &&
                    !m.isError &&
                    m.content.includes(source.trim()),
            );
            const outcome = restart
                ? receipt?.status === 'interrupted' &&
                  calls === 2 &&
                  grants === 1 &&
                  (await readFile(join(workspace, 'count'), 'utf8').catch(() => null)) === '1'
                : task === 'diagnosis'
                  ? receipt?.response?.trim() === answer && contents === source
                  : grants === 1 && contents === source.replace(' < ', ' <= ');
            const passed = !rejected && outcome && (restart || (receipt?.status === 'completed' && evidence));
            rows.push({
                task,
                mode: live ? 'model' : 'scripted',
                passed,
                status: state.status,
                evidence: restart ? undefined : evidence,
                outcome,
                calls,
                grants,
                rejected,
                toolBytes,
                ms: Math.round(performance.now() - start),
                usage: live ? state.usage : undefined,
            });
        } finally {
            unsubscribe();
            await client.close();
            await rm(root, { recursive: true, force: true });
        }
    }
    return rows;
}
