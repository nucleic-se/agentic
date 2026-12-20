import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { batchToolPreviews, previewToolResult, readTextPage } from './ToolOutput.js';

export const piArchiveName = 'read_tool_result';

// Structural types let the caller retain its own SDK version and session lifecycle.
interface Message { role: string }
interface TextResult extends Message {
    role: 'toolResult';
    toolCallId: string;
    toolName: string;
    timestamp: number;
    content: [{ type: 'text'; text: string }];
}
interface Branch {
    getSessionId(): string;
    getBranch(): readonly { type: string; id: string; message?: Message }[];
}
interface Session<M extends Message> {
    readonly sessionManager: Branch;
    readonly model?: { contextWindow: number } | undefined;
    getActiveToolNames(): readonly string[];
    agent: {
        state: { systemPrompt: string; tools: readonly unknown[] };
        transformContext?: (input: M[], signal?: AbortSignal) => Promise<M[]>;
    };
}

function eligible(message?: Message): message is TextResult {
    if (message?.role !== 'toolResult') return false;
    const m = message as Partial<TextResult> & { isError?: boolean; details?: { truncation?: { truncated?: boolean } } };
    const block = m.content?.[0];
    return m.isError === false && !m.details?.truncation?.truncated &&
        typeof m.toolCallId === 'string' && typeof m.toolName === 'string' && Number.isFinite(m.timestamp) &&
        m.toolName !== piArchiveName && m.toolName !== 'read_output' &&
        Array.isArray(m.content) && m.content.length === 1 && block?.type === 'text' &&
        typeof block.text === 'string' && Object.keys(block).length === 2;
}

function digest(manager: Branch, id: string, m: TextResult) {
    return createHash('sha256')
        .update(JSON.stringify([manager.getSessionId(), id, m.toolCallId, m.toolName, m.timestamp, m.content]))
        .digest('base64url');
}

/** The host supplies the active manager and checks admission on every call. */
export function readPiToolResult(manager: Branch, args: { entryId: string; digest: string; offset?: number },
    active: () => boolean, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!active() || !args || Object.keys(args).some(key => !['entryId', 'digest', 'offset'].includes(key)) ||
        typeof args.entryId !== 'string' || !args.entryId || args.entryId.length > 128 ||
        (args.offset !== undefined && (!Number.isSafeInteger(args.offset) || args.offset < 0)) ||
        typeof args.digest !== 'string' || !/^[a-zA-Z0-9_-]{43}$/.test(args.digest)) {
        throw new Error('Unavailable history request');
    }
    const matches = manager.getBranch().filter(entry => entry.id === args.entryId);
    const entry = matches[0];
    if (matches.length !== 1 || entry.type !== 'message' || !eligible(entry.message) ||
        digest(manager, entry.id, entry.message) !== args.digest) {
        throw new Error('Saved result unavailable on this branch');
    }
    return readTextPage(entry.message.content[0].text, args.offset);
}

function key(m: TextResult) {
    return JSON.stringify([m.timestamp, m.toolName, m.toolCallId]);
}

function indexBranch(manager: Branch) {
    const sources = new Map<string, { id: string; message: TextResult } | null>();
    const ids = new Set<string>(), duplicates = new Set<string>();
    for (const { id, type, message } of manager.getBranch()) {
        if (ids.has(id)) duplicates.add(id);
        ids.add(id);
        if (type !== 'message' || !eligible(message)) continue;
        const k = key(message);
        sources.set(k, sources.has(k) ? null : { id, message });
    }
    return (message: TextResult) => {
        const source = sources.get(key(message));
        return source && source.id && source.id.length <= 128 && !duplicates.has(source.id) &&
            isDeepStrictEqual(source.message, message) ? source.id : undefined;
    };
}

/** Install only after granting and registering the bound reader. Compose after the SDK hook. */
export function installPiPreviews<M extends Message>(session: Session<M>, options: {
    estimateTokens(message: M): number;
    reserveTokens(): number;
    onPreview?(count: number, estimatedTokensSaved: number): void | Promise<void>;
}): void {
    const agent = session.agent;
    const previous = agent.transformContext;
    agent.transformContext = async (input, signal) => {
        const messages = previous ? await previous.call(agent, input, signal) : input;
        signal?.throwIfAborted();
        const window = session.model?.contextWindow;
        if (!window || !session.getActiveToolNames().includes(piArchiveName)) return messages;
        // Leave headroom for SDK compaction, framing and estimation error.
        const budget = Math.floor(0.8 * (window - Math.min(options.reserveTokens(), window / 2)));
        // Pi 1.x estimates the prompt and tool declarations inside system messages.
        const fixed = messages.some(m => m.role === 'system') ? 0 : Math.ceil((agent.state.systemPrompt.length + JSON.stringify(agent.state.tools).length) / 4);
        const groups: { tokens: number; protected: boolean; results: number[] }[] = [];
        let total = fixed;
        for (const [pos, m] of messages.entries()) {
            if (m.role !== 'toolResult' || !groups.length) groups.push({ tokens: 0, protected: false, results: [] });
            const group = groups.at(-1)!;
            const tokens = options.estimateTokens(m);
            group.tokens += tokens;
            total += tokens;
            if (eligible(m)) group.results.push(pos);
        }
        if (total <= budget) return messages;
        for (const group of groups.filter(g => g.results.length).slice(-2)) group.protected = true;
        const manager = session.sessionManager;
        let locate: ReturnType<typeof indexBranch> | undefined;
        let output = messages, count = 0, saved = 0;
        batchToolPreviews(groups, budget, fixed, (index, needed) => {
            let reduction = 0;
            for (const pos of groups[index].results) {
                const m = messages[pos];
                if (!eligible(m) || m.content[0].text.length <= 1200) continue;
                locate ??= indexBranch(manager);
                const entryId = locate(m);
                if (!entryId) continue;
                const args = { entryId, digest: digest(manager, entryId, m), offset: 0 };
                const text = previewToolResult(m.content[0].text, `${piArchiveName}(${JSON.stringify(args)})`);
                if (!text) continue;
                const projected = { ...m, content: [{ type: 'text', text }] };
                const delta = options.estimateTokens(m) - options.estimateTokens(projected);
                if (delta <= 0) continue;
                if (output === messages) output = messages.slice();
                output[pos] = projected;
                count++;
                reduction += delta;
                if (reduction >= needed) break;
            }
            saved += reduction;
            return reduction;
        });
        if (count && options.onPreview) {
            try { Promise.resolve(options.onPreview(count, saved)).catch(() => {}); } catch { /* telemetry only */ }
        }
        return output;
    };
}
