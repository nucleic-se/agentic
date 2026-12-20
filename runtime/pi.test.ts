import { expect, it, vi } from 'vitest';
import { installPiPreviews, piArchiveName, readPiToolResult } from './pi.js';

function fixture() {
    const messages = Array.from({ length: 5 }, (_, timestamp) => [
        { role: 'assistant', content: [{ type: 'text', text: 'inspect' }] },
        { role: 'toolResult', timestamp, toolCallId: 'repeat', toolName: 'inspect', isError: false,
          content: [{ type: 'text', text: String(timestamp).repeat(7999) + '😀' + 'end'.repeat(1000) }] },
    ]).flat();
    const entries = messages.map((message, index) => ({ id: String(index), type: 'message', message }));
    const manager = { getSessionId: vi.fn(() => 'session'), getBranch: vi.fn(() => entries) };
    const previous = vi.fn(async (input: typeof messages) => input);
    const session = {
        agent: { state: { systemPrompt: '', tools: [] }, transformContext: previous },
        model: { contextWindow: 16000 }, sessionManager: manager, getActiveToolNames: () => [piArchiveName],
    };
    const onPreview = vi.fn();
    const options = { estimateTokens: (m: typeof messages[number]) => Math.ceil(m.content[0].text.length / 4),
        reserveTokens: () => 4000, onPreview };
    const project = (signal?: AbortSignal) => {
        const transform: (input: typeof messages, signal?: AbortSignal) => Promise<typeof messages> = session.agent.transformContext;
        return transform(messages, signal);
    };
    const locator = (text: string) => JSON.parse(/read_tool_result\((\{.*?\})\)/.exec(text)![1]);
    return { messages, entries, manager, session, previous, options, project, locator };
}

it('uses the existing Pi hook and estimator without changing evidence, protecting recent batches', async () => {
    const { session, options, project, messages, manager, previous, locator } = fixture();
    const before = structuredClone(messages);
    options.onPreview.mockImplementation(() => { throw new Error('offline'); });
    installPiPreviews(session, options);
    const output = await project();
    expect(previous).toHaveBeenCalledOnce();
    expect(manager.getBranch).toHaveBeenCalledOnce();
    expect(options.onPreview).toHaveBeenCalledOnce();
    expect(output.slice(-4)).toEqual(before.slice(-4));
    expect(messages).toEqual(before);
    const args = locator(output[1].content[0].text);
    const first = readPiToolResult(manager, args, () => true);
    expect(first.nextOffset).toBe(7999);
    const last = readPiToolResult(manager, { ...args, offset: first.nextOffset }, () => true);
    expect(last.eof).toBe(true);
    expect(first.content + last.content).toBe(before[1].content[0].text);
    expect(() => readPiToolResult(manager, args, () => false)).toThrow(/Unavailable/);
    expect(() => readPiToolResult(manager, { ...args, sessionId: 'other' }, () => true)).toThrow(/Unavailable/);
    expect(() => readPiToolResult(manager, args, () => true, AbortSignal.abort())).toThrow(/abort/i);
    manager.getSessionId.mockReturnValue('different');
    expect(() => readPiToolResult(manager, args, () => true)).toThrow(/unavailable/);
    manager.getSessionId.mockReturnValue('session');
    manager.getBranch.mockReturnValue([]);
    expect(() => readPiToolResult(manager, args, () => true)).toThrow(/unavailable/);
});

it('avoids branch reads without pressure or a reader and respects cancellation', async () => {
    const { session, options, project, messages, manager } = fixture();
    installPiPreviews(session, options);
    await expect(project(AbortSignal.abort())).rejects.toThrow(/abort/i);
    session.model.contextWindow = 96000;
    expect(await project()).toBe(messages);
    session.model.contextWindow = 16000;
    session.getActiveToolNames = () => [];
    expect(await project()).toBe(messages);
    expect(manager.getBranch).not.toHaveBeenCalled();
});

it('never advertises ambiguous entries, modified messages or reader pages', async () => {
    const { session, options, project, messages, entries, previous } = fixture();
    entries.push({ ...entries[0], id: entries[1].id });
    messages[3].toolName = piArchiveName;
    const modified = structuredClone(messages);
    modified[5].content[0].text += ' revised';
    previous.mockResolvedValue(modified);
    installPiPreviews(session, options);
    expect(await project()).toBe(modified);
    expect(options.onPreview).not.toHaveBeenCalled();
});

it('rejects invalid page offsets before consulting the branch', () => {
    const { manager } = fixture();
    for (const offset of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
        expect(() => readPiToolResult(manager, { entryId: 'entry', digest: 'a'.repeat(43), offset }, () => true)).toThrow();
    }
    expect(manager.getBranch).not.toHaveBeenCalled();
});

it('rejects a formerly valid reference after entry replacement or duplicate insertion', async () => {
    const { session, options, project, entries, manager, locator } = fixture();
    installPiPreviews(session, options);
    const args = locator((await project())[1].content[0].text);
    entries.push(entries[1]);
    expect(() => readPiToolResult(manager, args, () => true)).toThrow(/unavailable/);
    entries.pop();
    entries[1].message.content[0].text = 'different evidence';
    expect(() => readPiToolResult(manager, args, () => true)).toThrow(/unavailable/);
});

it('counts transcript system instructions once when Pi includes them in its own estimate', async () => {
    const { session, options, project, messages } = fixture();
    session.agent.state.systemPrompt = 'x'.repeat(8000);
    messages.unshift({ role: 'system', content: [{type:'text', text:session.agent.state.systemPrompt}] });
    session.model.contextWindow = 24500; // 16,400 available, about 15,800 used
    installPiPreviews(session, options);
    expect(await project() === messages).toBe(true);
});
