import { expect, it } from 'vitest';
import { providerOptions } from './provider-options.js';

it('defaults to OpenAI subscription with Astra and requires explicit API model and budget', () => {
    expect(providerOptions([], {})).toMatchObject({ provider: 'openai', auth: 'subscription', model: 'gpt-6-astra' });
    expect(providerOptions([], { AGENTIC_MODEL: 'chosen' }).model).toBe('chosen');
    expect(providerOptions(['--provider', 'openai'], {}).model).toBe('gpt-6-astra');
    expect(() => providerOptions(['--auth', 'api-key', '--model', 'chosen'], {})).toThrow('context-tokens');
    expect(providerOptions(['--provider', 'anthropic', '--auth', 'api-key', '--model', 'chosen', '--context-tokens', '32000'], {}))
        .toMatchObject({ provider: 'anthropic', auth: 'api-key', model: 'chosen', tokenBudget: 32000 });
});

it('validates choices without silently falling back or requiring a model during login', () => {
    expect(providerOptions(['--provider', 'anthropic', '--login'], {})).toMatchObject({ login: true, model: 'claude-sonnet-4-6' });
    expect(() => providerOptions(['--provider', 'typo'], {})).toThrow('provider must');
    expect(() => providerOptions(['--auth', 'typo'], {})).toThrow('auth must');
    expect(() => providerOptions(['--auth', 'api-key', '--login'], {})).toThrow('API keys');
    expect(() => providerOptions(['--auth', 'api-key', '--model', 'chosen', '--auth-file', '/unused'], {})).toThrow('--auth-file is for subscription');
    expect(() => providerOptions(['--context-tokens', 'NaN'], {})).toThrow('positive safe integer');
    expect(() => providerOptions(['--model'], {})).toThrow('Missing value');
});

it('uses a bounded local budget and refuses credential or login options with Ollama', () => {
    const args = ['--provider','ollama','--model','fixture:1'];
    expect(providerOptions(args,{})).toMatchObject({provider:'ollama',auth:'local',tokenBudget:8192});
    for (const invalid of [['--auth','subscription'],['--login'],['--auth-file','path']])
        expect(()=>providerOptions([...args,...invalid],{})).toThrow();
});

it('reserves an explicit output limit strictly inside the working budget', () => {
    const base = ['--provider','ollama','--model','fixture','--output-tokens'];
    expect(providerOptions([...base,'768'],{})).toMatchObject({outputTokens:768});
    for (const bad of ['0','-1','1e2','1.2','8192','9007199254740992'])
        expect(()=>providerOptions([...base,bad],{})).toThrow('output-tokens');
});
