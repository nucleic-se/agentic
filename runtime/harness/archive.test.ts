import { expect, it, vi } from 'vitest';
import { archiveToolRuntime } from './archive.js';
import { defaultCodingPolicy } from './defaults.js';

it('pages exact current-session sources and rejects model-supplied session identities', async () => {
    const content = 'source evidence '.repeat(1300);
    const read = vi.fn(async () => [{ role: 'tool_result' as const, toolCallId: 'opaque', content }]);
    const runtime = archiveToolRuntime(read);
    let recovered = '', offset = 0;
    do {
        const result = await runtime.call('read_tool_result', { callId: 'opaque', offset }, { sessionId: 'host-owned' });
        expect(result.ok).toBe(true);
        const page = JSON.parse(result.content);
        expect(page.content.length).toBeLessThanOrEqual(8000);
        recovered += page.content;
        offset = page.nextOffset;
        if (page.eof) break;
    } while (offset < content.length);
    expect(recovered).toBe(content);
    expect(read).toHaveBeenCalledWith('host-owned', undefined);
    const calls = read.mock.calls.length;
    expect((await runtime.call('read_tool_result', { callId: 'opaque', sessionId: 'other' }, { sessionId: 'host-owned' })).ok).toBe(false);
    expect((await runtime.call('read_tool_result', { callId: 'opaque' })).ok).toBe(false);
    expect(read).toHaveBeenCalledTimes(calls);
    expect((await runtime.call('read_tool_result', { messageIndex: 0 }, { sessionId: 'host-owned' })).ok).toBe(true);
    expect((await runtime.call('read_tool_result', { callId: 'missing' }, { sessionId: 'host-owned' })).ok).toBe(false);
});
it('allows archive reads under the default coding policy', async () => {
    expect(await defaultCodingPolicy().evaluate({ name: 'read_tool_result', args: { callId: 'a' } })).toEqual({ kind: 'allow' });
});

it('rejects stale generated references after a transcript replacement even if both locators are reused', async () => {
    const { archivedToolResultReference, archivedToolResultDefinition } = await import('./archive.js');
    const source = { role: 'tool_result' as const, toolName: 'read', toolCallId: 'again', content: 'first' };
    const host = { sessionId: 'local' };
    for (const index of [undefined, 0]) {
        const ref = archivedToolResultReference(source, 0, [archivedToolResultDefinition()], index)!;
        const args = JSON.parse(ref.slice(ref.indexOf('(') + 1, -1));
        const runtime = archiveToolRuntime(async () => [source]);
        expect((await runtime.call('read_tool_result', args, host)).ok).toBe(true);
        const replaced = archiveToolRuntime(async () => [{ ...source, content: 'second' }]);
        expect((await replaced.call('read_tool_result', args, host)).ok).toBe(false);
    }
});

it('leaves already projected native output attached to its original reader', async () => {
    const { archivedToolResultReference, archivedToolResultDefinition } = await import('./archive.js');
    const { projectToolOutput } = await import('../ToolOutput.js');
    const content = projectToolOutput('x'.repeat(8000), 'read_output({"id":"example"})', 4000)!;
    expect(archivedToolResultReference({ role:'tool_result', toolName:'shell_run', toolCallId:'one', content },
        1, [archivedToolResultDefinition()])).toBeNull();
});
