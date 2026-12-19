import { it, expect, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const roots: string[] = [];
const root = () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentic-cli-'));
    roots.push(dir);
    return dir;
};
afterEach(() => {
    for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function fixture() {
    const workspace = root(),
        data = root();
    const requests: { tools: { function: { name: string } }[]; messages: { content: string }[] }[] = [];
    const server = createServer(async (req, res) => {
        let body = '';
        for await (const chunk of req) body += chunk;
        const request = JSON.parse(body);
        requests.push(request);
        if (request.messages.at(-1)?.content === 'interrupt') return;
        const write = request.messages.at(-1)?.content === 'write';
        const delta = write
            ? {
                  tool_calls: [
                      {
                          index: 0,
                          id: 'c1',
                          type: 'function',
                          function: {
                              name: 'fs_write',
                              arguments: JSON.stringify({ path: 'marker', content: 'no' }),
                          },
                      },
                  ],
              }
            : { content: 'answer' };
        const choice = { index: 0, delta, finish_reason: write ? 'tool_calls' : 'stop' };
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end('data: ' + JSON.stringify({ choices: [choice] }) + '\n\ndata: [DONE]\n\n');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('missing address');
    const run = async (args: string[], input = '', cwd = workspace) => {
        const child = spawn(
            process.execPath,
            [
                join(process.cwd(), 'dist/demo/agent/main.js'),
                '--data',
                data,
                '--auth',
                'api-key',
                '--model',
                'dummy',
                '--context-tokens',
                '32000',
                ...args,
            ],
            {
                cwd,
                env: {
                    HOME: data,
                    PATH: process.env.PATH,
                    AGENTIC_OPENAI_API_KEY: 'dummy',
                    AGENTIC_OPENAI_BASE_URL: 'http://127.0.0.1:' + address.port + '/v1',
                },
                timeout: 6000,
            },
        );
        let out = '',
            err = '';
        child.stdout.on('data', (x) => (out += x));
        child.stderr.on('data', (x) => (err += x));
        if (args.includes('interrupt')) server.once('request', () => child.kill('SIGINT'));
        child.stdin.end(input);
        const [code] = await once(child, 'close');
        return { code, out, err };
    };
    return { requests, run, workspace, close: () => server.close() };
}

it('rejects unknown and repeated flags before dispatch', async () => {
    const f = await fixture();
    try {
        for (const args of [['--read-onyl'], ['--model', 'other']]) {
            expect((await f.run(args)).code).toBe(1);
        }
        expect(f.requests).toHaveLength(0);
    } finally {
        f.close();
    }
});
it('waits for piped input, restricts tools, continues only a matching workspace and composition', async () => {
    const f = await fixture();
    try {
        expect(await f.run(['--read-only'], 'hello')).toMatchObject({ code: 0, out: 'answer\n' });
        const names = f.requests[0].tools.map((x) => x.function.name);
        expect(names).toContain('fs_read');
        expect(names).not.toContain('fs_write');
        expect(names).not.toContain('shell_run');
        const args = ['--continue', '--json', '--read-only', 'follow up'];
        const result = await f.run(args);
        expect(JSON.parse(result.out)).toMatchObject({ status: 'completed', response: 'answer' });
        expect(f.requests[1].messages.some((m) => m.content === 'hello')).toBe(true);
        expect((await f.run(args, '', root())).code).toBe(1);
        expect((await f.run(['--continue', '--print', 'next'])).code).toBe(1);
        expect(f.requests).toHaveLength(2);
    } finally {
        f.close();
    }
});
it('exits blocked on approval without executing or replaying', async () => {
    const f = await fixture();
    try {
        const r = await f.run(['--json', 'write']);
        expect(r.code).toBe(2);
        expect(JSON.parse(r.out)).toMatchObject({ status: 'blocked', sessionId: expect.any(String) });
        expect(existsSync(join(f.workspace, 'marker'))).toBe(false);
        expect(f.requests).toHaveLength(1);
    } finally {
        f.close();
    }
}, 10000);

it('reports failed admission without sending a model request', async () => {
    const f = await fixture();
    try {
        const r = await f.run(['--json', '--resume', 'absent', 'next']);
        expect(r.code).toBe(1);
        expect(JSON.parse(r.out)).toMatchObject({ status: 'failed' });
        expect(f.requests).toHaveLength(0);
    } finally {
        f.close();
    }
});

it('does not silently consume an empty pipe as a successful interactive session', async () => {
    const f = await fixture();
    try {
        const result = await f.run([]);
        expect(result.code).toBe(1);
        expect(result.err).toMatch(/prompt|stdin/);
        expect(f.requests).toHaveLength(0);
    } finally {
        f.close();
    }
});

it('cancels a pending inference and returns a single interrupted result', async () => {
    const f = await fixture();
    try {
        const r = await f.run(['--json', 'interrupt']);
        expect(r.code).toBe(130);
        expect(JSON.parse(r.out)).toMatchObject({ status: 'interrupted' });
        expect(f.requests).toHaveLength(1);
    } finally {
        f.close();
    }
}, 10000);

it('stops option parsing at -- and enforces the requested output allowance', async () => {
    const f = await fixture();
    try {
        expect((await f.run(['--','prompt','--planning'])).code).toBe(1);
        expect((await f.run(['--output-tokens','512','--','--json'])).out).toBe('answer\n');
        expect(f.requests).toHaveLength(1);
        expect(f.requests[0]).toMatchObject({max_tokens:512});
        expect(f.requests[0].messages.at(-1)?.content).toBe('--json');
    } finally { f.close(); }
});

it('emits one failed JSON document even if the session closes with an error after completion', async () => {
    const {spawnSync} = await import('node:child_process');
    const preset = `export async function createDefaultAgent() {
        let commandId;
        return {create: async()=>({id:'s'}),get: async()=>({status:'idle',queue:[],approvals:[]}),
          subscribe:()=>()=>{},submit:async(id,text,o)=>{commandId=o.commandId},
          wait:async()=>({inputReceipts:[{commandId,status:'completed',response:'done'}]}),
          close:async()=>{throw Error('cleanup failed')}};
    }`;
    const hook = `export async function resolve(specifier,context,next) {
        if(specifier.endsWith('/harness/preset.js')) return {url:'data:text/javascript,'+encodeURIComponent(${JSON.stringify(preset)}),shortCircuit:true};
        return next(specifier,context);
    }`;
    const init = `import {register} from 'node:module';register(${JSON.stringify('data:text/javascript,'+encodeURIComponent(hook))},import.meta.url)`;
    const r = spawnSync(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(init),
        'dist/demo/agent/main.js','--data',root(),'--json','hello'],{encoding:'utf8',timeout:5000});
    expect(r.status).toBe(1);
    expect(JSON.parse(r.stdout)).toMatchObject({status:'failed',error:expect.stringContaining('cleanup failed')});
});
