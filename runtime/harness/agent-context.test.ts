import { expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codingAgentContext } from './agent-context.js';
import { compositionFingerprint } from './composition.js';
import { defaultAgentExtensions } from './preset.js';
import type { Message } from '../../contracts/llm.js';

it('shares the default coding context with another driver and refreshes workspace instructions', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'shared-coding-context-'));
    try {
        await writeFile(join(workspace, 'AGENTS.md'), 'FIRST_WORKSPACE_RULE');
        const local = await (await defaultAgentExtensions({ workspace, tokenBudget: 16000 })).find(e => e.roles?.context)!.roles!.context!();
        const other = codingAgentContext({ workspace, tokenBudget: 16000 });
        const messages: Message[] = [{ role: 'user', content: 'Inspect source' },
            { role: 'assistant', content: '', toolCalls: [{ id: 'source', name: 'read', args: {} }] },
            { role: 'tool_result', toolCallId: 'source', content: 'Original evidence' }];
        const signal = new AbortController().signal;
        for (const rule of ['FIRST_WORKSPACE_RULE', 'UPDATED_WORKSPACE_RULE']) {
            await writeFile(join(workspace, 'AGENTS.md'), rule);
            const actual = await other.assemble(messages, signal);
            expect(actual).toEqual(await local.assemble(messages, signal));
            expect(actual.system).toContain(rule);
            expect(actual.messages.at(-1)?.content).toContain('"toolCallId":"source"');
            expect(messages.at(-1)?.content).toBe('Original evidence');
        }
        const maintenance = await other.assemble(messages, signal, { system: 'Maintenance owns this request', reservedOutputTokens: 100 });
        expect(maintenance.system).toBe('Maintenance owns this request');
        expect(maintenance.report?.usage.reservedOutputTokens).toBe(100);
    } finally { await rm(workspace, { recursive: true, force: true }); }
});

it('the default recovers oversized human history through checkpoints, including a rejected draft and serialized restart', async () => {
    const { agentContext } = await import('./agent-context.js');
    const { createHarnessExecution } = await import('./execution.js');
    const history: Message[] = Array.from({ length: 30 }, (_, i) => [
        { role: 'user' as const, content: `Meeting ${i}: ${'original evidence '.repeat(150)}` },
        { role: 'assistant' as const, content: `Read meeting ${i}` },
    ]).flat();
    history.push({ role: 'user', content: 'Current objective: finish the task' });
    const original = structuredClone(history);
    const context = agentContext('Host rules', 4000, { checkpointMaxTokens: 256 });
    const provider = { turn: async () => { throw new Error('Must only prepare'); }, structured: async () => { throw new Error('unused'); } };
    const execution = createHarnessExecution({ context, provider });
    await expect(agentContext('Host rules', 4000, { protectUserMessages: 'all' }).assemble(history, new AbortController().signal)).rejects.toThrow('protected');
    await expect(agentContext('Host rules', 4000, { checkpointing: false }).assemble(history, new AbortController().signal)).rejects.toThrow('protected');
    let state: unknown, calls = 0, repaired = false;
    const sourceIndexes = new Set<number>();
    for (;;) {
        const step = await context.lifecycle!.prepare({ request: { messages: history, maxTokens: 256 }, state }, execution);
        expect(step.prepared.report!.usage.totalTokens).toBeLessThanOrEqual(4000);
        if (step.kind === 'task') {
            expect(step.prepared.request.messages.some(m => m.content === history.at(-1)!.content)).toBe(true);
            expect(step.prepared.request.messages.some(m => m.content.includes('Preserved objective'))).toBe(true);
            expect(sourceIndexes.size).toBeGreaterThan(20);
            break;
        }
        const evidence = JSON.parse(step.prepared.request.messages[0].content);
        expect(evidence.requirements).toEqual([{ index: history.length - 1, content: history.at(-1)!.content }]);
        for (const source of evidence.sources ?? []) sourceIndexes.add(source.index);
        if (step.metadata.rejection) {
            repaired = true;
            expect(evidence.sources[0].content).toBe(history[0].content);
        }
        const transition = step.reduce({ message: { role: 'assistant', content: calls === 0 ? '' : 'Preserved objective; earlier meeting evidence processed.' },
            stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20 } });
        state = JSON.parse(JSON.stringify(transition.state));
        if (++calls > 40) throw new Error('Checkpointing failed to make progress');
    }
    expect(calls).toBeGreaterThan(2);
    expect(repaired).toBe(true);
    expect(history).toEqual(original);
});

it('keeps pressure previews stable across appended groups and rechecks archive access', async () => {
    const { agentContext } = await import('./agent-context.js');
    const { archivedToolResultDefinition } = await import('./archive.js');
    const signal = new AbortController().signal;
    const tools = [archivedToolResultDefinition()];
    const history: Message[] = Array.from({ length: 7 }, (_, i): Message[] => [
        { role: 'assistant', content: '', toolCalls: [{ id: String(i), name: 'read', args: {} }] },
        { role: 'tool_result', toolName: 'read', toolCallId: String(i), content: 'a'.repeat(3200) + 'end' + i },
    ]).flat();
    const original = structuredClone(history);
    const stable = agentContext('', 5100);
    const { budgetedContext } = await import('./context.js');
    const normal = budgetedContext('', 5100, { includeToolCallIds: true, protectUserMessages: 'latest', referenceToolResult: () => null });
    const first = history.slice(0, 12);
    const prepared = await stable.assemble(first, signal, { tools });
    const next = await stable.assemble(history, signal, { tools });
    expect(prepared.messages).toHaveLength(first.length);
    expect(next.messages.slice(0, first.length)).toEqual(prepared.messages);
    expect(prepared.messages[1].content).toContain('read_tool_result');
    expect(prepared.messages[1].content).toContain('historical');
    expect(prepared.messages[1].content).toContain('end0');
    expect(next.report!.usage.totalTokens).toBeLessThanOrEqual(5100);
    expect(await stable.assemble(history, signal)).toEqual(await normal.assemble(history, signal));
    expect(await stable.assemble(history.slice(0, 4), signal, { tools }))
        .toEqual(await normal.assemble(history.slice(0, 4), signal, { tools }));
    expect(history).toEqual(original);
});

it('addresses reused tool IDs in the original transcript even behind a checkpoint', async () => {
    const { agentContext } = await import('./agent-context.js');
    const { archivedToolResultDefinition } = await import('./archive.js');
    const { createHarnessExecution } = await import('./execution.js');
    const { readArchivedToolResult } = await import('../ToolOutput.js');
    const context = agentContext('', 2600);
    const execution = createHarnessExecution({ context, provider: {
        turn: async () => { throw Error('unexpected dispatch'); }, structured: async () => { throw Error('unused'); },
    } });
    const messages: Message[] = ['old', 'current'].flatMap(label => [
        { role: 'assistant' as const, content: '', toolCalls: [{ id: 'same', name: 'read', args: {} }] },
        { role: 'tool_result' as const, toolName: 'read', toolCallId: 'same', content: label.repeat(5000) },
    ]);
    const request = { messages, tools: [archivedToolResultDefinition()] };
    for (const state of [undefined, { kind: 'checkpoint', checkpoint: { through: 2, text: 'Previous work' } }]) {
        const step = await context.lifecycle!.prepare({ request, state }, execution);
        expect(step.kind).toBe('task');
        const text = step.prepared.request.messages.at(-1)!.content;
        const args = JSON.parse(text.match(/read_tool_result\((.+?)\)/)![1]);
        expect(readArchivedToolResult(messages, args).content).toBe(messages[3].content.slice(0, 8000));
    }
});

it('guides read-only reviews to verify the decisive branch without changing editing or caller prompts', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'coding-review-'));
    try {
        const prepare = async (readOnly: boolean, system?: string) => {
            const extensions = await defaultAgentExtensions({ workspace, readOnly, system, tokenBudget: 8192 });
            const context = await extensions.find(e => e.roles?.context)!.roles!.context!();
            return context.assemble([{ role: 'user', content: 'Review the change' }], new AbortController().signal);
        };
        const review = await prepare(true);
        expect(review.system).toContain('trace the decisive branch and its guards');
        expect(review.system).toContain('state what remains unverified');
        expect((await prepare(false)).system).not.toContain('For reviews,');
        expect((await prepare(true, 'Caller rules')).system).toBe('Caller rules');
    } finally { await rm(workspace, { recursive: true, force: true }); }
});

it.each([
    { readOnly: true, system: undefined, compatible: false },
    { readOnly: false, system: undefined, compatible: true },
    { readOnly: true, system: 'Caller rules', compatible: true },
    { readOnly: true, system: '', compatible: true },
])('checks pre-review continuation for readOnly=$readOnly system=$system', async ({ readOnly, system, compatible }) => {
    const current = await defaultAgentExtensions({ workspace: process.cwd(), readOnly, system, tokenBudget: 8192 });
    const previous = current.map(extension => extension.id === 'context.budgeted'
        ? { ...extension, version: '20.0.0' } : extension);
    expect(compositionFingerprint(current) === compositionFingerprint(previous)).toBe(compatible);
});
