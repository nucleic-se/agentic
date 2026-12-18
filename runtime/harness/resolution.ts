import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { executionResultMessage, toToolResultMessage, toolResultDigest } from '../ToolOutput.js';
import { commitJournalTransition } from '../ExecutionJournal.js';
import type { ToolExecution } from '../../contracts/agent.js';
import type { Operation, SessionRecord, SessionStore, OperationResolution } from './types.js';

/** Snapshot caller-supplied evidence before a host performs its revision-checked commit. */
export function validateOperationResolution(resolution: OperationResolution): OperationResolution {
    const input = structuredClone(resolution);
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0 || typeof input.evidence !== 'string' || !input.evidence.trim() || input.evidence.length > 16000)
        throw new Error('Resolution requires a revision and bounded evidence');
    if (!input.result || typeof input.result.ok !== 'boolean' || typeof input.result.content !== 'string' || ![undefined, 'validation', 'policy', 'runtime'].includes(input.result.errorKind))
        throw new Error('Resolution requires a known tool result');
    return input;
}

function operationCallId(op: Operation) {
    return op.callId ?? (op.output as ToolExecution | undefined)?.callId;
}

// A provider ID can recur across turns. Never infer ownership from result order.
// Preserve legacy single-call recovery, including interrupted calls without a result.
function resolutionIndex(record: SessionRecord, op: Operation, callId: string): number | undefined {
    const indices = record.messages.flatMap((m, i) => m.role === 'tool_result' && m.toolCallId === callId ? [i] : []);
    const owners = record.operations.filter(o => o.kind === 'tool' && operationCallId(o) === callId);
    if (owners.length === 1 && !indices.length) return -1;
    // Legacy interrupted intents may have a placeholder but no execution receipt.
    if (owners.length === 1 && indices.length === 1 && !op.output) {
        const message = record.messages[indices[0]];
        if (message.role === 'tool_result' && message.isError &&
            (!op.name || !message.toolName || op.name === message.toolName)) return indices[0];
        return undefined;
    }
    if (indices.length !== owners.length) return undefined;

    // Match the multiset of persisted receipts without relying on turn order.
    // Equal results elsewhere are harmless unless they collide with our target.
    const available = new Map<string, number[]>();
    for (const index of indices) {
        const message = record.messages[index];
        if (message.role !== 'tool_result') return undefined;
        const key = toolResultDigest(message);
        const bucket = available.get(key) ?? [];
        bucket.push(index);
        available.set(key, bucket);
    }
    let target: number | undefined;
    for (const owner of [op, ...owners.filter(o => o !== op)]) {
        const execution = owner.output as ToolExecution | undefined;
        const call = { id: callId, name: owner.name };
        if (execution?.callId !== undefined && execution.callId !== callId) return undefined;
        const expected = owner.resolution ? toToolResultMessage(call, owner.resolution.result)
            : execution?.plan ? executionResultMessage(execution)
            : execution?.result ? toToolResultMessage(call, execution.result)
            : undefined;
        if (!expected) return undefined;
        const matches = available.get(toolResultDigest(expected));
        if (!matches?.length) return undefined;
        if (owner === op) {
            if (matches.length !== 1 || !isDeepStrictEqual(record.messages[matches[0]], expected)) return undefined;
            target = matches[0];
        }
        matches.pop();
    }
    return target;
}

/** Shared pure transition for running hosts and fenced offline operator recovery. */
export function applyOperationResolution(record: SessionRecord, operationId: string, resolution: OperationResolution): void {
    if (record.status === 'running' || record.status === 'waiting' || record.activeRunId)
        throw new Error('Finish the run before resolving an operation');
    if (record.revision !== resolution.expectedRevision) throw new Error('Session revision conflict');
    const op = record.operations.find(item => item.id === operationId);
    if (!op || op.kind !== 'tool' || op.status !== 'unknown') throw new Error('Operation is not an unresolved tool effect');
    const callId = operationCallId(op);
    if (!callId) throw new Error('Legacy operation lacks a tool call identity; preserve it for manual reconciliation');
    const index = resolutionIndex(record, op, callId);
    if (index === undefined) throw new Error('Ambiguous tool result identity; preserve the session for manual reconciliation');
    op.status = resolution.result.ok ? 'completed' : 'failed';
    op.resolution = structuredClone(resolution);
    const message = toToolResultMessage({ id: callId, name: op.name }, { ...resolution.result, content: resolution.result.content });
    delete record.contextState;
    if (index >= 0) record.messages[index] = message;
    else record.messages.push(message);
    if (!record.operations.some(item => item.kind === 'tool' && item.status === 'unknown')) {
        record.status = 'interrupted';
        delete record.error;
    }

}

/** The caller must own the store and fence host admission before offline mutation. */
export async function resolveSessionOperation(store: Pick<SessionStore, 'get' | 'commit'>, id: string,
    operationId: string, resolution: OperationResolution): Promise<SessionRecord> {
    const input = validateOperationResolution(resolution);
    return commitJournalTransition(store, id, {
        update(record) { applyOperationResolution(record, operationId, input); record.updatedAt = Date.now(); },
        event: record => ({ schemaVersion: 1 as const, id: randomUUID(), sessionId: id, sequence: record.revision,
            timestamp: record.updatedAt, type: 'tool.resolved', data: { operationId, ...input } }),
    });
}

/** Safe operational metadata; excludes prompts, tool arguments, results and errors. */
export function inspectSessionRecovery(record: SessionRecord) {
    return {
        sessionId: record.id, revision: record.revision, status: record.status,
        active: Boolean(record.activeRunId) || record.status === 'running' || record.status === 'waiting',
        unresolvedToolCount: record.operations.filter(op => op.kind === 'tool' && ['intent','partial','unknown'].includes(op.status)).length,
        unfinishedInputCount: (record.inputReceipts ?? []).filter(r => ['accepted','running','interrupted'].includes(r.status)).length,
        queuedInputs: record.queue.length, pendingApprovals: record.approvals.length,
        unfinishedInputs: (record.inputReceipts ?? []).filter(r => r.status === 'accepted' || r.status === 'running' || r.status === 'interrupted').slice(0, 100).map(r => ({id:r.commandId.slice(0, 256),status:r.status})),
        unresolvedTools: record.operations.filter(op => op.kind === 'tool' && ['intent','partial','unknown'].includes(op.status)).slice(0, 100).map(op => {
            const callId = operationCallId(op);
            return {
                id: op.id.slice(0, 256), name: op.name?.slice(0, 256), callId: op.callId?.slice(0, 256), status: op.status,
                resolvable: op.status === 'unknown' && !!callId && resolutionIndex(record, op, callId) !== undefined,
            };
        }),
    };
}
