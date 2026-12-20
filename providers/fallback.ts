import { LLMProtocolError, type ILLMProvider, type ProviderCallOptions, type StructuredRequest,
    type TurnRequest, type TurnResponse } from '../contracts/llm.js'
import { OllamaProvider } from './ollama.js'
import { providerSignal } from './cancellation.js'

export const fallbackNotice = 'You are in temporary fallback mode with reduced capabilities. Use only the available tools. Defer work that exceeds your current capabilities.'

export interface FallbackRoute {
    provider: ILLMProvider
    /** Intersected with the host's current grant. Defaults to no tools. */
    tools?: readonly string[]
    maxRequestBytes?: number
    maxOutputTokens?: number
    timeoutMs?: number
    ready?: (signal?: AbortSignal) => Promise<boolean>
}

export interface FallbackOptions {
    cooldownMs?: number
    onAttempt?: (event: {index: number, outcome: 'success' | 'unavailable' | 'skipped'}) => void
}

export function unavailableProvider(error: unknown): boolean {
    if (!(error instanceof Error) || error.name !== 'Error') return error instanceof TypeError && error.message === 'fetch failed'
    if ('status' in error && typeof error.status === 'number') return [429, 500, 502, 503, 504, 529].includes(error.status)
    return /^(?:[\w.-]+: )?HTTP (?:429|500|502|503|504|529)\b|^(?:fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|server_overloaded|usage_limit_reached)\b/i.test(error.message)
        || /^OllamaProvider: HTTP 404\b.*model .*not found/i.test(error.message)
}

function restricted<T extends TurnRequest | StructuredRequest>(request: T, route: FallbackRoute): T {
    const copy = { ...request, system: [request.system, fallbackNotice].filter(Boolean).join('\n\n'),
        messages: request.messages.map(message => {
            if (message.role !== 'assistant') return message
            const { continuation, ...visible } = message
            return visible
        }) }
    delete copy.cacheScope
    if (route.maxOutputTokens !== undefined) copy.maxTokens = Math.min(request.maxTokens ?? Infinity, route.maxOutputTokens)
    if ('tools' in copy) copy.tools = copy.tools?.filter(tool => route.tools?.includes(tool.name))
    return copy
}

/** One instance per primary configuration and authority scope. Only retries inference. */
export class FallbackProvider implements ILLMProvider {
    private readonly until = new Map<number, number>()
    private readonly routes: readonly (FallbackRoute | null)[]
    /** Use null only when an external runtime already handled the primary failure. */
    constructor(primary: ILLMProvider | null, fallbacks: readonly FallbackRoute[], private readonly options: FallbackOptions = {}) {
        this.routes = [primary && {provider: primary}, ...fallbacks]
    }

    private async run<R extends TurnRequest | StructuredRequest, T>(request: R, options: ProviderCallOptions | undefined,
        started: () => boolean, call: (provider: ILLMProvider, index: number, input: R, options?: ProviderCallOptions) => Promise<T>): Promise<T> {
        const pinned = 'previousResponseId' in request && request.previousResponseId !== undefined
        for (const [index, route] of this.routes.entries()) {
            if (pinned && index > 0) break
            if (!route) continue
            options?.signal?.throwIfAborted()
            if (options?.deadline !== undefined && options.deadline <= Date.now()) throw new Error('Provider deadline exceeded')
            if (!pinned && Date.now() < (this.until.get(index) ?? 0)) continue
            const report = (outcome: 'success' | 'unavailable' | 'skipped') => {
                try { this.options.onAttempt?.({index, outcome}) } catch { /* diagnostics cannot trigger retries */ }
            }
            const input = index ? restricted(request, route) : request
            if (route.maxRequestBytes !== undefined && Buffer.byteLength(JSON.stringify(input)) > route.maxRequestBytes) {
                report('skipped')
                continue
            }
            const timer = route.timeoutMs === undefined ? undefined : AbortSignal.timeout(route.timeoutMs)
            const effective = timer ? {...options, signal: options?.signal ? AbortSignal.any([options.signal, timer]) : timer} : options
            try {
                if (route.ready && !await route.ready(providerSignal(effective))) {
                    report('unavailable')
                    this.until.set(index, Date.now() + (this.options.cooldownMs ?? 60_000))
                    continue
                }
                effective?.signal?.throwIfAborted()
                if (options?.deadline !== undefined && options.deadline <= Date.now()) throw new Error('Provider deadline exceeded')
                const result = await call(route.provider, index, input, effective)
                effective?.signal?.throwIfAborted()
                this.until.delete(index)
                report('success')
                return result
            } catch (error) {
                if (pinned || started() || options?.signal?.aborted || (!timer?.aborted && !unavailableProvider(error))) throw error
                report('unavailable')
                this.until.set(index, Date.now() + (this.options.cooldownMs ?? 60_000))
            }
        }
        throw new Error('All configured providers are unavailable')
    }

    structured<T>(request: StructuredRequest, options?: ProviderCallOptions) {
        return this.run(request, options, () => false, (provider, _index, input, effective) =>
            provider.structured<T>(input, effective))
    }

    turn(request: TurnRequest, options?: ProviderCallOptions) {
        return this.complete(request, options)
    }

    streamTurn(request: TurnRequest, onDelta: (text: string) => void, options?: ProviderCallOptions) {
        return this.complete(request, options, onDelta)
    }

    private complete(request: TurnRequest, options?: ProviderCallOptions, onDelta?: (text: string) => void): Promise<TurnResponse> {
        let started = false
        return this.run(request, options, () => started, async (provider, index, input, effective) => {
            const allowed = new Set(input.tools?.map(tool => tool.name))
            const result = onDelta && provider.streamTurn
                ? await provider.streamTurn(input, text => { started ||= text.length > 0; onDelta(text) }, effective)
                : await provider.turn(input, effective)
            if (!index) return result
            if (result.message.toolCalls?.some(call => !allowed.has(call.name)))
                throw new LLMProtocolError('Fallback requested an unavailable tool', {usage:result.usage})
            const { responseId, ...response } = result
            const { continuation, ...message } = response.message
            return { ...response, message }
        })
    }
}

function inventoryUrl(baseUrl: string) {
    const url = new URL(baseUrl)
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash ||
        !/^\/v1\/?$/.test(url.pathname) || /(^|\.)ollama\.com\.?$/i.test(url.hostname)) throw Error('Expected a trusted local Ollama /v1 endpoint')
    return new URL('/api/tags', url)
}

const cloud = /(?:^|[:-])cloud$/i
/** No generation or model load. The operator must trust the server and its inventory. */
export async function localOllamaModels(baseUrl: string, signal?: AbortSignal): Promise<string[]> {
    const timeout = AbortSignal.timeout(3000)
    const response = await fetch(inventoryUrl(baseUrl), {redirect:'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout})
    if (!response.ok) throw Error('Ollama inventory unavailable')
    const data = await response.json() as {models: {name:string, remote_model?:string, remote_host?:string}[]}
    return data.models.filter(m => !m.remote_model && !m.remote_host && !cloud.test(m.name)).map(m => m.name)
}

// The operator approved one server. Never forward a prompt to a redirect target.
class LocalOllamaProvider extends OllamaProvider {
    protected override readonly redirect = 'error' as const
}

export function localOllamaFallback(config: {baseUrl:string, model:string, contextTokens:number, tools?:readonly string[]}): FallbackRoute {
    const {baseUrl, model, contextTokens} = config
    inventoryUrl(baseUrl)
    if (!model.trim() || cloud.test(model) || !Number.isSafeInteger(contextTokens) || contextTokens < 2048)
        throw Error('Expected a local model and context of at least 2048 tokens')
    const provider = new LocalOllamaProvider({baseUrl, model, apiKey:'', numCtx:contextTokens, reasoningEffort:'none', retry:{maxRetries:0}})
    return {provider, tools:config.tools ?? [], timeoutMs:60_000, maxOutputTokens:1024, maxRequestBytes: (contextTokens - 1024) * 2,
        async ready(signal) {
            try { return (await localOllamaModels(baseUrl, signal)).includes(model) }
            catch { signal?.throwIfAborted(); return false }
        }}
}
