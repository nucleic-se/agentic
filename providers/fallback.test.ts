import { afterEach, expect, it, vi } from 'vitest'
import { FallbackProvider, localOllamaFallback, localOllamaModels } from './index.js'
import { LLMProtocolError, type ILLMProvider, type TurnRequest, type TurnResponse } from '../contracts/llm.js'

const request: TurnRequest = { system: 'host rules', messages: [{ role: 'user', content: 'hello' }],
    tools: ['read', 'write'].map(name => ({ name, description: name, parameters: {} })) }
const ok: TurnResponse = { message: { role: 'assistant', content: 'ok' }, stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } }
const down = (message = 'HTTP 503 unavailable') => vi.fn(async () => { throw new Error(message) })
const provider = (turn: ILLMProvider['turn']): ILLMProvider => ({ turn, structured: down() })
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs() })

it('walks an ordered chain, cools failed routes and restores the primary', async () => {
    vi.useFakeTimers()
    const primary = vi.fn().mockRejectedValueOnce(new Error('usage_limit_reached')).mockResolvedValue(ok)
    const missing = down('OllamaProvider: HTTP 404 Not Found — model "gone" not found')
    const last = vi.fn().mockResolvedValue({ ...ok, responseId: 'private' })
    const events = vi.fn()
    const chain = new FallbackProvider(provider(primary), [{provider: provider(missing)}, {provider: provider(last), tools: ['read']}], { onAttempt: events })
    expect((await chain.turn(request)).responseId).toBeUndefined()
    await chain.turn(request)
    expect(primary).toHaveBeenCalledOnce()
    expect(missing).toHaveBeenCalledOnce()
    expect(last).toHaveBeenCalledTimes(2)
    expect(last.mock.calls[0][0].system).toMatch(/host rules.*temporary fallback/is)
    expect(last.mock.calls[0][0].system).not.toContain('usage_limit')
    expect(last.mock.calls[0][0].tools.map((t: {name:string}) => t.name)).toEqual(['read'])
    expect(request.tools).toHaveLength(2)
    vi.advanceTimersByTime(60_001)
    await chain.turn(request)
    expect(primary).toHaveBeenCalledTimes(2)
    expect(events.mock.calls.map(([e]) => e.index)).toEqual([0,1,2,2,0])
    expect(JSON.stringify(events.mock.calls)).not.toMatch(/hello|gone|usage_limit/)
})

it('rejects a fabricated tool call before returning it to the host', async () => {
    const chain = new FallbackProvider(provider(down()), [{provider: provider(async () => ({
        ...ok, message: { ...ok.message, toolCalls: [{ id:'id', name:'write', args:{} }] }
    }))}])
    await expect(chain.turn(request)).rejects.toThrow(/unavailable tool/)
})

it('does not cross providers on partial output, cancellation, continuation, protocol or permission errors', async () => {
    const next = down()
    const primary = { ...provider(down()), streamTurn: async (_r: TurnRequest, emit: (s: string) => void) => { emit('some'); throw Error('HTTP 503') } }
    const chain = new FallbackProvider(primary, [{provider:provider(next)}])
    await expect(chain.streamTurn(request, () => {})).rejects.toThrow('503')
    await expect(chain.turn({...request, previousResponseId:'x'})).rejects.toThrow('503')
    await expect(chain.turn(request, {signal:AbortSignal.abort()})).rejects.toThrow()
    await expect(chain.turn(request, {deadline:1})).rejects.toThrow()
    for (const error of [new LLMProtocolError('HTTP 503'), Error('HTTP 401'), Error('HTTP 404 invalid path'), Error('invalid JSON: HTTP 503')]) {
        await expect(new FallbackProvider(provider(async () => {throw error}), [{provider:provider(next)}]).turn(request)).rejects.toBe(error)
    }
    expect(next).not.toHaveBeenCalled()
})

it('does not send oversized context or opaque provider state to fallback', async () => {
    const small = down()
    const last = vi.fn().mockResolvedValue(ok)
    const chain = new FallbackProvider(provider(down()), [{provider:provider(small), maxRequestBytes: 10}, {provider:provider(last)}])
    await chain.turn({...request, messages:[{role:'assistant',content:'visible',continuation:{identity:'secret',format:'x',data:{},contentHash:'x'}}]})
    expect(small).not.toHaveBeenCalled()
    expect(last.mock.calls[0][0].messages).toEqual([{role:'assistant',content:'visible'}])
})

it('walks structured calls and fails closed during total outage', async () => {
    const structured = vi.fn().mockResolvedValue({value:{ok:true},usage:ok.usage})
    const chain = new FallbackProvider(provider(down()), [{provider:{...provider(down()),structured}}])
    await expect(chain.structured({...request,schema:{}})).resolves.toMatchObject({value:{ok:true}})
    expect(structured.mock.calls[0][0].system).toContain('temporary fallback')
    await expect(new FallbackProvider(provider(down()), [{provider:provider(down())}]).turn(request)).rejects.toThrow(/unavailable/)
})

it('checks exact local inventory without loading models or sending ambient keys', async () => {
    vi.stubEnv('AGENTIC_OLLAMA_API_KEY','secret')
    vi.stubEnv('AGENTIC_OPENAI_API_KEY','secret')
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({models:[{name:'a:1'},{name:'b',remote_model:'remote'},{name:'c:cloud'}]}))
       .mockResolvedValueOnce(Response.json({choices:[{message:{content:'ok'},finish_reason:'stop'}]}))
    vi.stubGlobal('fetch',fetch)
    const baseUrl = 'http://localhost:11434/v1'
    expect(await localOllamaModels(baseUrl)).toEqual(['a:1'])
    expect(fetch).toHaveBeenCalledOnce()
    expect(String(fetch.mock.calls[0][0])).toBe('http://localhost:11434/api/tags')
    const local = localOllamaFallback({baseUrl,model:'a:1',contextTokens:8192})
    await local.provider.turn(request)
    expect(new Headers(fetch.mock.calls[1][1].headers).has('authorization')).toBe(false)
    fetch.mockResolvedValueOnce(Response.json({choices:[{message:{content:'{}'},finish_reason:'stop'}]}))
    await local.provider.structured({messages:request.messages,schema:{}})
    fetch.mockResolvedValueOnce(new Response('unavailable',{status:503}))
    await expect(local.provider.streamTurn!(request, () => {})).rejects.toThrow('503')
    expect(fetch.mock.calls.map(([,init])=>init.redirect)).toEqual(['error','error','error','error'])
    expect(() => localOllamaFallback({baseUrl,model:'x:31b-cloud',contextTokens:8192})).toThrow()
})

it('allows a native host to enter fallback after its own pre-output failure, never for a continuation', async () => {
    const turn = vi.fn().mockResolvedValue(ok)
    const recovery = new FallbackProvider(null, [{provider:provider(turn)}])
    await expect(recovery.turn(request)).resolves.toEqual(ok)
    expect(turn.mock.calls[0][0].tools).toEqual([])
    await expect(recovery.turn({...request,previousResponseId:'private'})).rejects.toThrow()
    expect(turn).toHaveBeenCalledOnce()
})

it('budgets the restricted input and caps local output without increasing smaller allowances', async () => {
    const turn = vi.fn().mockResolvedValue(ok)
    const local = localOllamaFallback({baseUrl:'http://localhost:11434/v1',model:'fixture',contextTokens:2048})
    const chain = new FallbackProvider(null,[{...local,provider:provider(turn), ready:async()=>true}])
    const wide = {...request,tools:[{name:'hidden',description:'x'.repeat(3000),parameters:{}}]}
    await chain.turn(wide)
    await chain.turn({...wide,maxTokens:40})
    expect(turn.mock.calls.map(([r])=>r.maxTokens)).toEqual([1024,40])
    await expect(chain.turn({...request, messages:[{role:'user',content:'x'.repeat(3000)}]})).rejects.toThrow()
    expect(turn).toHaveBeenCalledTimes(2)
})

it('moves to the next local route on a route timeout but respects caller cancellation', async () => {
    const stall = provider(async (_request,options) => {
        await new Promise(resolve=>setTimeout(resolve,10))
        options?.signal?.throwIfAborted()
        throw Error('missing route timer')
    })
    const last=vi.fn().mockResolvedValue(ok)
    const chain = new FallbackProvider(null,[{provider:stall,timeoutMs:1},{provider:provider(last)}])
    await expect(chain.turn(request)).resolves.toEqual(ok)
    expect(last).toHaveBeenCalledOnce()
})
