import { expect, it } from 'vitest';
import { engineering } from './engineering.js';

it('grades file evidence, exact approved edits and interrupted replay on the real coding preset', async () => {
    const rows = await engineering();
    expect(rows.map((r) => [r.task, r.passed, r.calls])).toEqual([
        ['diagnosis', true, 2],
        ['patch', true, 3],
        ['interruption', true, 2],
    ]);
    expect(rows[0].toolBytes).toBeLessThan(rows[1].toolBytes);
});

it('fails plausible answers without evidence and rejects edits outside the fixture grant', async () => {
    const rows = await engineering({
        async structured() {
            throw Error('unused');
        },
        async turn(request) {
            const write = request.tools?.some((t) => t.name === 'fs_patch') && request.messages.length === 1;
            return {
                message: write
                    ? {
                          role: 'assistant',
                          content: '',
                          toolCalls: [
                              { id: 'unexpected', name: 'fs_write', args: { path: 'limit.js', content: 'wrong' } },
                          ],
                      }
                    : { role: 'assistant', content: '<' },
                stopReason: write ? 'tool_use' : 'end_turn',
                usage: { inputTokens: 1, outputTokens: 1 },
            };
        },
    });
    expect(rows[0]).toMatchObject({ passed: false, evidence: false });
    expect(rows[1]).toMatchObject({ passed: false, grants: 0, rejected: 1, outcome: false });
});
