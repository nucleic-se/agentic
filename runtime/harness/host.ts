import type { PolicyContext } from '../../contracts/IToolPolicy.js';
import { sessionSummary } from './session-summary.js';
import { isDeepStrictEqual } from 'node:util';
import type { ContextStep } from './context-lifecycle.js';
import { toToolResultMessage } from '../ToolOutput.js';
import { applyOperationResolution, validateOperationResolution } from './resolution.js';
import { createHash, randomUUID } from 'node:crypto';
import { LLMContextOverflowError } from '../../contracts/llm.js';
import type { Message, TurnRequest, TurnResponse, TokenUsage } from '../../contracts/llm.js';
import { composeDriver, compositionFingerprint, type DriverComposition, type HarnessClient } from './composition.js';
import { createHarnessExecution } from './execution.js';
import { commitJournalTransition } from '../ExecutionJournal.js';
import type { ExecutionLimits } from '../ExecutionOptions.js';
import { ExecutionLimitExceededError } from '../ExecutionOptions.js';
import type { OperationResolution, RuntimeObservation, SessionPage } from './types.js';
import type { Extension, HarnessRoles, RoleName, SessionClient, SessionRecord, SessionUpdate, SessionEvent, LoopServices, PendingApproval, SubmitOptions, MaintenanceOptions } from './types.js';

const REQUIRED: RoleName[] = ['store', 'loop', 'context', 'provider', 'tools', 'policy'];
function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
function assertId(id: string) {
    if (!/^[a-zA-Z0-9._-]{1,128}$/.test(id)) throw new Error('Invalid identifier');
}

function reconcileInterruptedMessages(record: SessionRecord) {
    const result: Message[] = [];
    for (let i = 0; i < record.messages.length; i++) {
        const message = record.messages[i];
        result.push(message);
        if (message.role !== 'assistant' || !message.toolCalls?.length) continue;
        const seen = new Set<string>();
        while (record.messages[i + 1]?.role === 'tool_result') {
            const tool = record.messages[++i];
            if (tool.role === 'tool_result') seen.add(tool.toolCallId);
            result.push(tool);
        }
        for (const call of message.toolCalls) if (!seen.has(call.id)) result.push({
            role: 'tool_result', toolCallId: call.id, toolName: call.name, isError: true,
            content: 'Run interrupted without a committed tool result. This action was not automatically repeated. Check execution history before retrying.',
        });
    }
    if (!isDeepStrictEqual(record.messages, result)) { delete record.contextState; }
    record.messages = result;
}

interface SessionComposition {
    extensions: Extension[];
    /** Synchronous notification, never awaited or journaled. Session id is for local routing. */
    onObservation?(event: RuntimeObservation, sessionId: string): void | Promise<void>;
    limits?: ExecutionLimits;
    /** Keep uncertain effects fenced while admitting new input; never resumes the failed run. */
    unknownToolOutcomes?: 'block' | 'isolate';
}
function compose(options: SessionComposition): Promise<SessionClient>;
function compose<Roles extends object, Client extends HarnessClient>(options: DriverComposition<Roles, Client>): Promise<Client>;
function compose<Roles extends object, Client extends HarnessClient>(
    options: SessionComposition | DriverComposition<Roles, Client>,
): Promise<SessionClient | Client> {
    if ('driver' in options) return composeDriver(options);
    if (options.unknownToolOutcomes !== undefined && !['block', 'isolate'].includes(options.unknownToolOutcomes)) return Promise.reject(new Error('Invalid unknown tool outcome policy'));
    const limits = { ...options.limits };
    for (const [key, value] of Object.entries(limits)) if (!Number.isSafeInteger(value) || value < 1 || (key === 'timeoutMs' && value > 2147483647)) return Promise.reject(new RangeError(`Invalid execution limit: ${key}`));
    return composeDriver<HarnessRoles, SessionClient>({ extensions: options.extensions, driver: {
        roles: REQUIRED,
        dispose: { store: store => store.close(), tools: tools => tools.close?.() },
        async start(roles, extensions) {
            const client = new HarnessSessionClient(roles, extensions, limits, options.unknownToolOutcomes ?? 'block', options.onObservation);
            try {
                await client.recover();
                return client;
            } catch (error) {
                await client.close();
                throw error;
            }
        },
    } });
}

/** The local session driver is the default composition, not a requirement of the harness. */
export function createHarness() { return { compose }; }

class HarnessSessionClient implements SessionClient {
    private readonly locks = new Map<string, Promise<unknown>>();
    private readonly runs = new Map<string, { controller: AbortController; promise: Promise<void> }>();
    private readonly approvals = new Map<string, { resolve: (allow: boolean) => void; sessionId: string; runId: string }>();
    private readonly listeners = new Set<(event: SessionUpdate) => void>();
    private readonly notifications = new Map<string, SessionUpdate>();
    private notifying = false;
    private closed = false;
    private closing = false;
    private closePromise?: Promise<void>;
    private readonly fingerprint: string;
    private readonly execution;
    constructor(private readonly roles: HarnessRoles, private readonly extensions: Extension[], private readonly limits: ExecutionLimits, private readonly unknownToolOutcomes: 'block' | 'isolate',
        private readonly onObservation?: SessionComposition['onObservation']) {
        this.execution = createHarnessExecution(roles);
        this.fingerprint = compositionFingerprint(extensions);
    }
    composition() {
        return this.extensions.map(e => ({ id: e.id, version: e.version, roles: Object.keys(e.roles ?? {}) }));
    }
    private assertAdmission() {
        this.assertOpen();
        if (this.closing) throw new Error('Harness is shutting down');
    }
    private assertOpen() {
        if (this.closed) throw new Error('Harness is closed');
    }
    private notify(event: SessionUpdate) {
        const key = `${event.sessionId}:${event.type}:${event.operationId ?? ''}`;
        const previous = this.notifications.get(key);
        this.notifications.set(key, event.type === 'delta' ? { ...event, text: ((previous?.text ?? '') + (event.text ?? '')).slice(-32768) } : event);
        if (this.notifying) return;
        this.notifying = true;
        setImmediate(() => {
            this.notifying = false;
            const events = [...this.notifications.values()];
            this.notifications.clear();
            for (const event of events) {
                for (const listener of this.listeners) {
                    try {
                        Promise.resolve(listener(structuredClone(event))).catch(() => {});
                    } catch {}
                }
            }
        });
    }
    subscribe(listener: (event: SessionUpdate) => void) {
        this.assertOpen();
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }
    private locked<T>(id: string, action: () => Promise<T>): Promise<T> {
        const previous = this.locks.get(id) ?? Promise.resolve();
        const next = previous.catch(() => {}).then(action);
        this.locks.set(id, next);
        void next.finally(() => {
            if (this.locks.get(id) === next) this.locks.delete(id);
        }).catch(() => {});
        return next;
    }
    async get(id: string) {
        this.assertOpen();
        assertId(id);
        const record = await this.roles.store.get(id);
        if (!record) throw new Error('Session not found');
        return record;
    }
    async list(page?: SessionPage) {
        this.assertOpen();
        return (await this.roles.store.list(page)).map(sessionSummary);
    }
    async events(id: string, afterSequence = 0, limit?: number) {
        await this.get(id);
        return this.roles.store.events(id, afterSequence, limit);
    }
    private async change(id: string, type: string, update: (record: SessionRecord) => void, data?: unknown) {
        return this.locked(id, async () => {
            this.assertOpen();
            const record = await commitJournalTransition(this.roles.store, id, {
                update(record) {
                    update(record);
                    record.updatedAt = Date.now();
                },
                event: record => ({
                    schemaVersion: 1,
                    id: randomUUID(),
                    sessionId: id,
                    runId: record.activeRunId,
                    sequence: record.revision,
                    type,
                    timestamp: record.updatedAt,
                    data,
                } as SessionEvent),
            });
            this.notify({ sessionId: id, type: 'changed', revision: record.revision, runId: record.activeRunId });
            return record;
        });
    }
    private addUsage(record: SessionRecord, usage: TokenUsage) {
        for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens', 'totalTokens', 'costUsd'] as const) {
            if (usage[key] !== undefined) record.usage[key] = (record.usage[key] ?? 0) + usage[key];
        }
    }
    private async executeModelEffect(id: string, runId: string, signal: AbortSignal,
        options: { projection?: 'conversation' | 'none'; maintenance?: MaintenanceOptions } &
            ({ request: TurnRequest; contextStep?: never } | { contextStep: ContextStep })): Promise<TurnResponse> {
        signal.throwIfAborted();
        const operationId = randomUUID();
        const prepared = options.contextStep ? options.contextStep.prepared : await this.execution.prepareModel({
            ...options.request,
            cacheScope: options.request.cacheScope ?? `${this.fingerprint}:${id}`,
            tools: options.request.tools ?? this.roles.tools.tools(),
        }, { signal });
        const report = prepared.report;
        const purpose = options.contextStep?.kind === 'maintenance' ? 'context' : options.maintenance ? 'maintenance' : 'task';
        const observer = this.onObservation;
        const onDispatch = observer && (() => {
            const emit = (event: RuntimeObservation) => {
                try { Promise.resolve(observer(event, id)).catch(() => {}); } catch { /* telemetry only */ }
            };
            if (purpose === 'task' && report) {
                let count = 0, estimatedTokensSaved = 0;
                for (const decision of report.decisions) {
                    if (decision.action === 'dropped' || !decision.references?.length) continue;
                    count += decision.references.length;
                    if (decision.tokens) estimatedTokensSaved += decision.tokens.original - decision.tokens.retained;
                }
                if (count) emit({ type: 'context.previews', count, estimatedTokensSaved });
            }
            emit({ type: 'model.dispatch', purpose });
        });
        return this.execution.dispatchModel(prepared, {
            operationId, signal, onDispatch, stream: !options.maintenance && options.contextStep?.kind !== 'maintenance',
            ...(options.maintenance ? { requireComplete: true, allowToolCalls: false } : {}),
            onDelta: text => this.notify({ sessionId: id, runId, operationId, type: 'delta', text }),
            onRequest: async request => {
                await this.change(id, 'model.request', () => {}, { operationId, request });
            },
            onIntent: intent => this.change(id, 'model.intent', record => {
                record.operations.push({
                    id: intent.operationId,
                    runId,
                    kind: 'model',
                    status: 'intent',
                    requestRef: { sessionId: id, sequence: record.revision + 1 },
                    createdAt: intent.startedAt,
                });
            }, { operationId, request: intent.request, ...(report ? { contextReport: report } : {}), purpose, ...(options.contextStep ? { contextMetadata: options.contextStep.metadata } : {}) }).then(() => undefined),
            onOutcome: async outcome => {
                const completed = outcome.outcome === 'completed' || outcome.outcome === 'partial';
                const data: Record<string, unknown> = { operationId, outcome: outcome.outcome, dispatched: outcome.dispatched, durationMs: outcome.durationMs };
                let projectionError: unknown;
                let projectionFailed = false;
                await this.change(id, completed ? 'model.completed' : 'model.failed', record => {
                    const op = record.operations.find(operation => operation.id === operationId);
                    if (!op || op.status !== 'intent') throw new Error('Model receipt has no pending journal intent');
                    op.dispatched = outcome.dispatched;
                    if ('response' in outcome) {
                        op.status = outcome.outcome;
                        op.output = outcome.response;
                        this.addUsage(record, outcome.usage);
                        if (options.contextStep?.reduce && (outcome.outcome === 'completed' || options.contextStep.kind === 'maintenance') && !signal.aborted) {
                            try {
                                const transition = options.contextStep.reduce(structuredClone(outcome.response));
                                const state = structuredClone(transition.state), decision = structuredClone(transition.decision);
                                record.contextState = state;
                                data.contextDecision = decision;
                                if (transition.error) {
                                    projectionFailed = true;
                                    projectionError = new Error(transition.error);
                                }
                            } catch (error) {
                                projectionFailed = true;
                                projectionError = error;
                            }
                        }
                        if (options.maintenance && outcome.outcome === 'completed' && !signal.aborted) {
                            try {
                                const messages = options.maintenance.project(structuredClone(outcome.response), structuredClone(record));
                                if (!Array.isArray(messages) || messages.some(message => !message || !['user', 'assistant', 'tool_result'].includes(message.role) || typeof message.content !== 'string')) throw new Error('Maintenance projector returned invalid messages');
                                data.previousMessages = structuredClone(record.messages);
                                data.messages = structuredClone(messages);
                                record.messages = structuredClone(messages);
                                delete record.contextState;
                            } catch (error) {
                                projectionFailed = true;
                                projectionError = error;
                            }
                        } else if (!options.maintenance && options.contextStep?.kind !== 'maintenance' && options.projection !== 'none' && outcome.outcome === 'completed') {
                            record.messages.push(structuredClone(outcome.response.message));
                        }
                    } else {
                        op.status = outcome.outcome === 'aborted' ? (outcome.dispatched ? 'unknown' : 'cancelled')
                            : outcome.dispatched && outcome.failure.kind === 'transport' ? 'unknown' : 'failed';
                        op.output = outcome.failure;
                        if (outcome.usage) this.addUsage(record, outcome.usage);
                    }
                }, data);
                // Preserve the successful model receipt even when a consumer's projector is invalid.
                if (projectionFailed) throw projectionError;
            },
        });
    }
    private async requestConversation(id: string, runId: string, request: TurnRequest, signal: AbortSignal,
        admit: () => void, maintenance?: MaintenanceOptions): Promise<TurnResponse> {
        const initial = await this.get(id);
        if (!isDeepStrictEqual(request.messages, initial.messages))
            throw new Error('Context lifecycle requires the complete current conversation');
        let overflowRecovered = false;
        for (;;) {
            signal.throwIfAborted();
            const record = await this.get(id);
            const step = await this.roles.context.lifecycle!.prepare({ state: structuredClone(record.contextState),
                request: { ...request, messages: record.messages, tools: request.tools ?? this.roles.tools.tools(),
                    cacheScope: request.cacheScope ?? `${this.fingerprint}:${id}` },
            }, { prepareModel: (request, options) => this.execution.prepareModel(request, { ...options, signal }) });
            admit();
            try {
                const response = await this.executeModelEffect(id, runId, signal, {
                    contextStep: step,
                    ...(step.kind === 'task' && maintenance ? { maintenance } : {}),
                });
                if (step.kind === 'task') return response;
            } catch (error) {
                const recover = this.roles.context.lifecycle!.recoverOverflow;
                if (!(error instanceof LLMContextOverflowError) || step.kind !== 'task' || maintenance ||
                    overflowRecovered || !recover || signal.aborted) throw error;
                const current = await this.get(id);
                const failed = current.operations.at(-1);
                if (failed?.kind !== 'model' || failed.runId !== runId || failed.status !== 'failed' ||
                    (failed.output as { kind?: string })?.kind !== 'context_overflow') throw error;
                const transition = recover.call(this.roles.context.lifecycle, structuredClone(current.contextState));
                await this.change(id, 'context.overflow', record => { record.contextState = structuredClone(transition.state); },
                    { operationId: failed.id, decision: transition.decision });
                if (transition.error) throw new Error(transition.error);
                overflowRecovered = true;
            }
        }
    }
    async recover() {
        for (const session of await this.roles.store.list()) {
            if (session.status !== 'running' && session.status !== 'waiting') continue;
            await this.change(session.id, 'run.recovered', record => {
                for (const op of record.operations) if (op.status === 'intent') op.status = 'unknown';
                // No approval remains executable after process recovery.
                reconcileInterruptedMessages(record);
                record.approvals = [];
                record.status = 'interrupted';
                for (const receipt of record.inputReceipts ?? []) if (receipt.status === 'running') {
                    receipt.status = 'interrupted'; receipt.error = 'Previous run was interrupted';
                }
                delete record.activeRunId;
                record.error = 'Previous run was interrupted. Review unknown operations before resuming; no operation will be repeated automatically.';
            });
        }
    }
    async create(title = 'New session') {
        this.assertAdmission();
        const now = Date.now();
        const record: SessionRecord = {
            id: randomUUID(),
            title: title.trim().slice(0, 120) || 'New session',
            revision: 0,
            createdAt: now,
            updatedAt: now,
            status: 'idle',
            messages: [],
            operations: [],
            approvals: [],
            commandIds: [],
            queue: [],
            usage: { inputTokens: 0, outputTokens: 0 },
            composition: this.fingerprint,
        };
        return this.locked(record.id, async () => {
            await this.roles.store.create(record);
            this.notify({ sessionId: record.id, type: 'changed', revision: 0 });
            return structuredClone(record);
        });
    }
    async fork(id: string) {
        this.assertAdmission();
        return this.locked(id, async () => {
            const parent = await this.get(id);
            if (this.runs.has(id) || parent.status === 'running' || parent.status === 'waiting') throw new Error('Cancel or finish the run before forking');
            if (parent.operations.some(op => op.kind === 'tool' && op.status === 'unknown')) throw new Error('Cannot fork a session with unknown tool outcomes');
            const now = Date.now();
            const child: SessionRecord = {
                ...structuredClone(parent),
                id: randomUUID(),
                title: `${parent.title} (fork)`.slice(0, 120),
                revision: 0,
                createdAt: now,
                updatedAt: now,
                status: 'idle',
                parent: { sessionId: id, revision: parent.revision },
                approvals: [],
                queue: [],
                commandIds: [],
                ...(parent.inputReceipts ? { inputReceipts: structuredClone(parent.inputReceipts.filter(receipt => receipt.status !== 'accepted')) } : {}),
            };
            delete child.activeRunId;
            delete child.pause;
            delete child.untrackedInputs;
            delete child.error;
            await this.roles.store.create(child);
            this.notify({ sessionId: child.id, type: 'changed', revision: 0 });
            return child;
        });
    }
    private checkRunnable(record: SessionRecord, newInput = false) {
        if (record.composition !== this.fingerprint) throw new Error('Session composition differs from this harness; open with its original extensions');
        if (!(newInput && this.unknownToolOutcomes === 'isolate') && record.operations.some(op => op.kind === 'tool' && op.status === 'unknown')) throw new Error('Unknown tool outcome requires manual reconciliation; resolve the operation with evidence or submit independent new input');
    }
    async submit(id: string, content: string, options: SubmitOptions) {
        this.assertAdmission();
        if (typeof content !== 'string' || !content.trim() || content.length > 32000) throw new Error('Message must contain 1–32000 characters');
        const { commandId, mode = 'enqueue' } = options;
        assertId(commandId);
        if (mode !== 'steer' && mode !== 'enqueue' && mode !== 'context') throw new Error('Invalid delivery mode');
        const metadata = structuredClone(options.metadata);
        const text = content.trim();
        const contentHash = createHash('sha256').update(text).digest('hex');
        let launch = false;
        const replay = Symbol('input replay');
        try {
            await this.change(id, 'input.accepted', record => {
                this.checkRunnable(record, true);
                const prior = record.inputReceipts?.find(receipt => receipt.commandId === commandId);
                if (prior || record.commandIds.includes(commandId)) {
                    // Older sessions can lack the hash or mode. Compare only recorded evidence.
                    const identity = prior ?? record.untrackedInputs?.find(input => input.commandId === commandId);
                    if ((identity && identity.contentHash !== contentHash) ||
                        (identity?.mode !== undefined && identity.mode !== mode) ||
                        !isDeepStrictEqual(prior?.metadata, metadata)) {
                        throw new Error('Input command ID was reused with different content, metadata or delivery mode');
                    }
                    launch = prior?.status === 'paused' && record.status === 'paused' && record.commandIds.includes(commandId);
                    // Leave the journal and revision untouched on an idempotent retry.
                    throw replay;
                }
                const contextOnly = mode === 'context';
                if (contextOnly && record.activeRunId) throw new Error('Cannot ingest context during an active run');
                record.commandIds.push(commandId);
                if (metadata === undefined) {
                    (record.untrackedInputs ??= []).push({ commandId, contentHash, mode });
                } else {
                    (record.inputReceipts ??= []).push({
                        commandId, contentHash, mode, metadata,
                        ...(contextOnly ? { status: 'completed', response: '' } : { status: 'accepted' }),
                    });
                }
                if (contextOnly) {
                    record.messages.push({ role: 'user', content: text });
                    return;
                }
                record.queue.push({ id: commandId, content: text, mode });
                launch = true;
                if (record.title === 'New session') record.title = text.slice(0, 80);
            }, { commandId, ...(metadata === undefined ? {} : { contentHash, metadata }) });
        } catch (error) {
            if (error !== replay) throw error;
        }
        if (launch && !this.runs.has(id)) this.launch(id);
    }
    async resume(id: string) {
        this.assertAdmission();
        const record = await this.get(id);
        this.checkRunnable(record, record.status === 'paused');
        if (this.runs.has(id)) throw new Error('Session is already running');
        if (!record.messages.length && !record.queue.length) throw new Error('Session has no input');
        this.launch(id);
    }
    async wait(id: string) {
        await this.get(id);
        while (this.runs.has(id)) await this.runs.get(id)!.promise.catch(() => undefined);
        return this.get(id);
    }
    async replaceMessages(id: string, expectedRevision: number, messages: Message[]) {
        this.assertAdmission();
        const replacement = structuredClone(messages);
        return this.locked(id, async () => {
            const record = await this.get(id);
            if (this.runs.has(id) || record.status === 'running' || record.status === 'waiting') throw new Error('Cannot replace messages during a run');
            this.checkRunnable(record);
            if (record.revision !== expectedRevision) throw new Error('Session revision conflict');
            if (record.queue.length) throw new Error('Cannot replace messages with pending input');
            const previous = record.messages;
            record.messages = replacement;
            delete record.contextState;
            record.revision++;
            record.updatedAt = Date.now();
            await this.roles.store.commit(id, expectedRevision, record, {
                schemaVersion: 1, id: randomUUID(), sessionId: id, sequence: record.revision,
                type: 'messages.replaced', timestamp: record.updatedAt,
                data: { previousMessages: previous, messages: replacement },
            });
            this.notify({ sessionId: id, type: 'changed', revision: record.revision });
            return structuredClone(record);
        });
    }
    async resolveOperation(id: string, operationId: string, resolution: OperationResolution): Promise<SessionRecord> {
        this.assertAdmission();
        assertId(id);
        assertId(operationId);
        const input = validateOperationResolution(resolution);
        return this.change(id, 'tool.resolved', record => {
            if (this.runs.has(id) || record.status === 'running' || record.status === 'waiting') throw new Error('Finish the run before resolving an operation');
            applyOperationResolution(record, operationId, input);
        }, { operationId, ...input });
    }
    async maintain(id: string, options: MaintenanceOptions): Promise<SessionRecord> {
        this.assertAdmission();
        assertId(id);
        if (!options.system?.trim() || options.system.length > 32000 || typeof options.project !== 'function') throw new Error('Maintenance requires a system instruction and pure projector');
        const maxTokens = options.maxTokens ?? 4096;
        if (!Number.isSafeInteger(maxTokens) || maxTokens < 1) throw new Error('Maintenance maxTokens must be a positive safe integer');
        if (this.runs.has(id)) throw new Error('Session is already running');
        const controller = new AbortController();
        const maintenance = { ...options, maxTokens };
        let result: SessionRecord | undefined;
        const promise = Promise.resolve().then(async () => {
            result = await this.runMaintenance(id, maintenance, controller);
        }).finally(async () => {
            this.runs.delete(id);
            if (!this.closed && !this.closing && !controller.signal.aborted) {
                const record = await this.get(id);
                if (record.status === 'idle' && record.queue.length) this.launch(id);
            }
        });
        // Reserve before the first await so input, cancel and shutdown observe the maintenance run.
        this.runs.set(id, { controller, promise });
        await promise;
        return result!;
    }
    private async runMaintenance(id: string, options: MaintenanceOptions, controller: AbortController): Promise<SessionRecord> {
        const runId = randomUUID(), signal = controller.signal;
        const timer = this.limits.timeoutMs === undefined ? undefined : setTimeout(() => controller.abort(new ExecutionLimitExceededError('time', this.limits.timeoutMs!)), this.limits.timeoutMs);
        let started = false;
        try {
            const current = await this.change(id, 'maintenance.started', record => {
                signal.throwIfAborted();
                this.checkRunnable(record);
                if (record.status === 'running' || record.status === 'waiting' || record.queue.length) throw new Error('Maintenance requires a session without active or queued work');
                record.status = 'running';
                record.activeRunId = runId;
                delete record.error;
            });
            started = true;
            const request = { system: options.system, messages: current.messages, tools: [], maxTokens: options.maxTokens };
            if (this.roles.context.lifecycle) {
                let modelCount = 0;
                await this.requestConversation(id, runId, request, signal, () => {
                    if (this.limits.maxModelCalls !== undefined && modelCount >= this.limits.maxModelCalls) throw new ExecutionLimitExceededError('model-calls', this.limits.maxModelCalls);
                    modelCount++;
                }, options);
            } else {
                await this.executeModelEffect(id, runId, signal, { request, maintenance: options });
            }
            signal.throwIfAborted();
            return await this.change(id, 'maintenance.completed', record => {
                record.status = 'idle';
                delete record.activeRunId;
            });
        } catch (error) {
            if (started) await this.change(id, 'maintenance.failed', record => {
                record.status = signal.aborted ? 'interrupted' : 'failed';
                record.error = errorText(error);
                for (const operation of record.operations) if (operation.runId === runId && operation.status === 'intent') operation.status = 'unknown';
                delete record.activeRunId;
            }).catch(() => undefined);
            throw error;
        } finally {
            clearTimeout(timer);
        }
    }
    async cancel(id: string) {
        await this.get(id);
        this.runs.get(id)?.controller.abort(new Error('Cancelled by user'));
        for (const pending of this.approvals.values()) if (pending.sessionId === id) pending.resolve(false);
    }
    async approve(id: string, approvalId: string, allow: boolean) {
        this.assertAdmission();
        if (typeof allow !== 'boolean') throw new Error('Approval must be a boolean');
        const pending = this.approvals.get(approvalId);
        if (!pending || pending.sessionId !== id) throw new Error('Approval is stale or belongs to another session');
        await this.change(id, 'approval.resolved', record => {
            if (this.runs.get(id)?.controller.signal.aborted || record.activeRunId !== pending.runId || !record.approvals.some(a => a.id === approvalId)) throw new Error('Approval is stale');
            record.approvals = record.approvals.filter(a => a.id !== approvalId);
            record.status = 'running';
        }, { approvalId, allow });
        this.approvals.delete(approvalId);
        pending.resolve(allow);
    }
    private launch(id: string) {
        if (this.runs.has(id) || this.closed || this.closing) return;
        const controller = new AbortController();
        // Reserve synchronously; run work begins in a microtask.
        const promise = Promise.resolve().then(() => this.run(id, controller)).finally(async () => {
            this.runs.delete(id);
            if (!this.closed && !this.closing && !controller.signal.aborted) {
                const record = await this.get(id);
                if (record.status === 'idle' && record.queue.length) this.launch(id);
            }
        });
        this.runs.set(id, { controller, promise });
        void promise.catch(() => {});
    }
    private async requestToolApproval(
        sessionId: string,
        runId: string,
        signal: AbortSignal,
        context: PolicyContext & { reason: string },
    ): Promise<boolean> {
        signal.throwIfAborted();
        const approval: PendingApproval = {
            ...structuredClone(context),
            id: randomUUID(),
            runId,
            createdAt: Date.now(),
        };
        let resolve!: (allow: boolean) => void;
        const decision = new Promise<boolean>(r => {
            resolve = r;
        });
        this.approvals.set(approval.id, { sessionId, runId, resolve });
        const aborted = () => resolve(false);
        signal.addEventListener('abort', aborted, { once: true });
        try {
            await this.change(sessionId, 'approval.requested', record => {
                record.approvals.push(approval);
                record.status = 'waiting';
            });
            if (signal.aborted) return false;
            return await decision;
        } finally {
            signal.removeEventListener('abort', aborted);
            this.approvals.delete(approval.id);
        }
    }
    private async run(id: string, controller: AbortController) {
        const runId = randomUUID();
        const signal = controller.signal;
        let modelCount = 0;
        let toolCount = 0;
        let stopped: Error | undefined;
        const checkActive = () => {
            if (stopped) throw stopped;
            signal.throwIfAborted();
        };
        const stop = (message: string) => {
            stopped ??= new Error(message);
            return stopped;
        };
        const timer = this.limits.timeoutMs === undefined ? undefined : setTimeout(() => controller.abort(new ExecutionLimitExceededError('time', this.limits.timeoutMs!)), this.limits.timeoutMs);
        try {
            await this.change(id, 'run.started', record => {
                this.checkRunnable(record, record.queue.length > 0 || record.status === 'paused');
                record.status = 'running';
                record.activeRunId = runId;
                delete record.error;
                delete record.pause;
                // Forks retain historical receipts, but only own commands accepted in the child.
                for (const receipt of record.inputReceipts ?? []) {
                    if (receipt.status !== 'paused' || !record.commandIds.includes(receipt.commandId)) continue;
                    receipt.status = 'running';
                    receipt.runId = runId;
                    delete receipt.error;
                }
            });
            // Like input replay, an empty poll must leave the journal untouched. Select under the submit lock.
            const emptyQueue = Symbol('empty queue');
            const takeQueued = async (mode: 'steer' | 'enqueue'): Promise<Message[]> => {
                const picked: Message[] = [];
                await this.change(id, 'input.delivered', record => {
                    const selected = record.queue.filter(item => item.mode === mode);
                    if (!selected.length) throw emptyQueue;
                    record.queue = record.queue.filter(item => item.mode !== mode);
                    for (const item of selected) {
                        picked.push({ role: 'user', content: item.content });
                        const receipt = record.inputReceipts?.find(receipt => receipt.commandId === item.id);
                        if (receipt) { receipt.status = 'running'; receipt.runId = runId; }
                    }
                    record.messages.push(...picked);
                }).catch(error => {
                    if (error !== emptyQueue) throw error;
                });
                return picked;
            };
            const append = async (messages: Message[]) => {
                if (!messages.length) return;
                await this.change(id, 'messages.appended', record => {
                    record.messages.push(...structuredClone(messages));
                }, messages);
            };
            await takeQueued('steer');
            await takeQueued('enqueue');
            const services: LoopServices = {
                signal,
                // Raw request snapshot; the model effect assembles once after loop overrides are final.
                context: async () => {
                    signal.throwIfAborted();
                    return { messages: (await this.get(id)).messages };
                },
                messages: async () => (await this.get(id)).messages,
                append, takeQueued,
                model: {
                    request: async (request, options) => {
                        checkActive();
                        const admit = () => {
                            checkActive();
                            if (this.limits.maxModelCalls !== undefined && modelCount >= this.limits.maxModelCalls) throw new ExecutionLimitExceededError('model-calls', this.limits.maxModelCalls);
                            modelCount++;
                        };
                        if (this.roles.context.lifecycle && options?.projection !== 'none')
                            return this.requestConversation(id, runId, request, signal, admit);
                        admit();
                        return this.executeModelEffect(id, runId, signal, { request, projection: options?.projection });
                    },
                },
                tools: {
                    executeBatch: async calls => {
                        checkActive();
                        const exceeded = this.limits.maxToolCallsPerBatch !== undefined && calls.length > this.limits.maxToolCallsPerBatch
                            ? new ExecutionLimitExceededError('tool-batch', this.limits.maxToolCallsPerBatch)
                            : this.limits.maxToolCalls !== undefined && toolCount + calls.length > this.limits.maxToolCalls
                                ? new ExecutionLimitExceededError('tool-calls', this.limits.maxToolCalls) : undefined;
                        if (exceeded) {
                            await this.change(id, 'tools.not-dispatched', record => {
                                for (const call of calls) {
                                    record.operations.push({ id: randomUUID(), runId, kind: 'tool', status: 'cancelled', dispatched: false,
                                        callId: call.id, name: call.name, input: call.args, createdAt: Date.now(),
                                        output: { dispatched: false, status: 'skipped', error: exceeded.message } });
                                    record.messages.push(toToolResultMessage(call, { ok: false, errorKind: 'policy', content: 'Not dispatched: ' + exceeded.message }));
                                }
                            });
                            throw exceeded;
                        }
                        toolCount += calls.length;
                        const operationIds = new Map<string, string>();
                        const { executions } = await this.execution.tools(calls, {
                            tools: this.roles.tools,
                            policy: { evaluate: async context => {
                                const record = await this.get(id);
                                const repeated = (args: Record<string, unknown>) => record.operations.some(op =>
                                    op.kind === 'tool' && op.status === 'unknown' && op.name === context.name &&
                                    (op.input === undefined || isDeepStrictEqual(op.input, args)));
                                if (repeated(context.args)) return { kind: 'deny' as const, reason: 'Not dispatched: this tool operation has unresolved effects. Reconcile its outcome before repeating it; independent work may continue.' };
                                const decision = await this.roles.policy.evaluate(context);
                                if ((decision.kind === 'rewrite' || decision.kind === 'confirm') && decision.args) {
                                    const checked = this.roles.tools.validate(context.name, structuredClone(decision.args));
                                    if (checked.ok && repeated(checked.args))
                                        return { kind: 'deny' as const, reason: 'Not dispatched: rewritten arguments repeat an operation with unresolved effects.' };
                                }
                                return decision;
                            } },
                            signal,
                            sessionId: id,
                            maxToolCallsPerTurn: this.limits.maxToolCallsPerBatch,
                            confirmToolCall: context => this.requestToolApproval(id, runId, signal, context),
                            emit: async event => {
                                if (event.type === 'tool_start') {
                                    checkActive();
                                    const operationId = randomUUID();
                                    operationIds.set(event.callId, operationId);
                                    await this.change(id, 'tool.intent', record => {
                                        record.operations.push({
                                            id: operationId,
                                            runId,
                                            kind: 'tool',
                                            status: 'intent',
                                            name: event.name,
                                            callId: event.callId,
                                            input: event.input,
                                            createdAt: Date.now(),
                                        });
                                    });
                                } else if (event.type === 'tool_end') {
                                    const operationId = operationIds.get(event.callId);
                                    if (operationId && event.execution.dispatched !== false && (['unknown', 'timeout', 'cancelled'].includes(event.execution.status))) {
                                        stop('Tool outcome is unknown after timeout or cancellation; reconcile before continuing');
                                    }
                                    await this.change(id, 'tool.completed', record => {
                                        if (operationId) {
                                            const op = record.operations.find(o => o.id === operationId)!;
                                            op.dispatched = event.execution.dispatched;
                                            if (['unknown', 'timeout', 'cancelled'].includes(event.execution.status)) {
                                                op.status = event.execution.dispatched === false ? 'cancelled' : 'unknown';
                                            } else if (event.execution.status === 'success') {
                                                op.status = 'completed';
                                            } else {
                                                op.status = 'failed';
                                            }
                                            op.output = event.execution;
                                        }
                                        const execution = event.execution;
                                        const content = execution.result?.content ?? execution.error ?? `Tool call ${execution.status}`;
                                        record.messages.push(toToolResultMessage({ id: execution.callId, name: execution.plan.name }, { ...execution.result, ok: execution.status === 'success', content: content }));
                                    }, event.execution);
                                }
                            },
                        }).catch(error => {
                            throw stop(errorText(error));
                        });
                        if (executions.some(execution => execution.dispatched !== false && ['unknown', 'timeout', 'cancelled'].includes(execution.status))) {
                            throw stop('Tool outcome is unknown after timeout or cancellation; reconcile before continuing');
                        }
                        if (executions.some(execution => execution.hookFailure)) throw stop('Post-tool hook failed; effect receipt preserved');
                        return executions;
                    },
                },
            };
            await this.roles.loop.run(services);
            checkActive();
            await this.change(id, 'run.completed', record => {
                for (const receipt of record.inputReceipts ?? []) if (receipt.runId === runId && receipt.status === 'running') {
                    receipt.status = 'completed';
                    receipt.response = record.messages.filter(message => message.role === 'assistant').at(-1)?.content ?? '';
                }
                record.status = 'idle';
                record.approvals = [];
                delete record.activeRunId;
            });
        } catch (error) {
            await this.change(id, 'run.failed', record => {
                reconcileInterruptedMessages(record);
                const reason = signal.aborted ? signal.reason : error;
                const safePause = reason instanceof ExecutionLimitExceededError && !record.operations.some(op => op.runId === runId && op.kind === 'tool' && ['intent', 'partial', 'unknown'].includes(op.status));
                record.status = safePause ? 'paused' : signal.aborted ? 'interrupted' : 'failed';
                if (safePause) record.pause = { kind: reason.kind, limit: reason.limit };
                record.error = errorText(error);
                for (const receipt of record.inputReceipts ?? []) if (receipt.runId === runId && receipt.status === 'running') {
                    receipt.status = record.status;
                    receipt.error = record.error;
                }
                record.approvals = [];
                for (const op of record.operations) if (op.runId === runId && op.status === 'intent') op.status = 'unknown';
                delete record.activeRunId;
            }).catch(() => {});
        } finally {
            clearTimeout(timer);
        }
    }
    close(): Promise<void> {
        if (this.closePromise) return this.closePromise;
        this.closing = true;
        // Install the shared completion before invoking cancellation callbacks.
        this.closePromise = Promise.resolve().then(() => this.finishClose());
        return this.closePromise;
    }
    private async finishClose() {
        for (const run of this.runs.values()) run.controller.abort(new Error('Harness shutting down'));
        for (const approval of this.approvals.values()) approval.resolve(false);
        await Promise.allSettled([...this.runs.values()].map(run => run.promise));
        // Commands admitted before shutdown may still be committing even when no run exists.
        // Repeat because completing one serialized action can expose its queued successor.
        while (this.locks.size) await Promise.allSettled([...this.locks.values()]);
        this.closed = true;
        this.listeners.clear();
    }
}
