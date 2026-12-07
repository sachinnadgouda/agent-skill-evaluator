import {chmodSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {agentAdapters, executeAgent} from './agents.js';

function fakeCodex(program: string, sandbox = true): {directory: string; cleanup(): void} {
    const directory = mkdtempSync(join(tmpdir(), 'skill-eval-agent-test-'));
    const executable = join(directory, 'codex');
    const help = sandbox ? '--sandbox workspace-write\\n' : 'usage: codex exec\n';
    writeFileSync(executable, `#!${process.execPath}\nif (process.argv.includes('--help')) { process.stdout.write('${help}'); } else { ${program} }\n`);
    chmodSync(executable, 0o700);
    return {directory, cleanup: () => rmSync(directory, {recursive: true, force: true})};
}

test('agent execution requires opt-in and reports missing binaries accurately', () => {
    const request = {prompt: 'synthetic task', cwd: process.cwd(), timeoutMs: 1000};
    const skipped = executeAgent(agentAdapters.codex, request, {approved: false, pathValue: ''});
    assert.equal(skipped.observation.status, 'SKIPPED');
    const missing = executeAgent(agentAdapters.codex, request, {approved: true, pathValue: ''});
    assert.equal(missing.observation.status, 'NOT_CONFIGURED');
    const unsupported = executeAgent(agentAdapters.claude, request, {approved: true, pathValue: ''});
    assert.equal(unsupported.observation.status, 'UNSUPPORTED');
});

test('Codex JSON events normalize response and tool usage', () => {
    const observation = agentAdapters.codex.normalize([
        JSON.stringify({type: 'item.completed', item: {type: 'agent_message', text: 'synthetic answer'}}),
        JSON.stringify({type: 'item.completed', item: {type: 'command_execution'}}),
        JSON.stringify({type: 'turn.completed', usage: {input_tokens: 12, output_tokens: 4}})
    ].join('\n'), '', 0, 40);
    assert.equal(observation.status, 'PASSED');
    assert.equal(observation.response, 'synthetic answer');
    assert.equal(observation.toolCalls, 1);
    assert.equal(observation.inputTokens, 12);
});

test('agent adapters classify authentication failures without treating them as task failures', () => {
    const codex = agentAdapters.codex.normalize(
        JSON.stringify({type: 'error', message: 'Authentication required'}),
        '', 1, 10
    );
    assert.equal(codex.status, 'AUTHENTICATION_FAILED');
    const claude = agentAdapters.claude.normalize(
        JSON.stringify({is_error: true, result: 'Not authenticated'}),
        '', 1, 10
    );
    assert.equal(claude.status, 'AUTHENTICATION_FAILED');
    const unavailable = agentAdapters.codex.normalize('', 'internal runtime error', 1, 10);
    assert.equal(unavailable.status, 'INFRASTRUCTURE_ERROR');
});

test('Codex subprocess reports auth failures and timeouts', () => {
    const request = {prompt: 'synthetic task', cwd: process.cwd(), timeoutMs: 1000};
    const auth = fakeCodex("process.stderr.write('Authentication required; please login'); process.exit(1);");
    try {
        const result = executeAgent(agentAdapters.codex, request, {approved: true, pathValue: auth.directory});
        assert.equal(result.observation.status, 'AUTHENTICATION_FAILED');
    } finally {
        auth.cleanup();
    }

    const slow = fakeCodex('setTimeout(() => process.exit(0), 2000);');
    try {
        const result = executeAgent(agentAdapters.codex, {...request, timeoutMs: 20}, {approved: true, pathValue: slow.directory});
        assert.equal(result.observation.status, 'TIMED_OUT');
    } finally {
        slow.cleanup();
    }
});

test('Codex execution fails closed when the CLI does not advertise its sandbox mode', () => {
    const fake = fakeCodex("process.exit(0);", false);
    try {
        const result = executeAgent(agentAdapters.codex, {
            prompt: 'synthetic task', cwd: process.cwd(), timeoutMs: 1000
        }, {approved: true, pathValue: fake.directory});
        assert.equal(result.observation.status, 'UNSUPPORTED');
        assert.match(result.observation.error ?? '', /did not verify/);
    } finally {
        fake.cleanup();
    }
});

test('agent subprocess receives a reduced environment without parent credential variables', () => {
    const previous = process.env.SYNTHETIC_API_KEY;
    process.env.SYNTHETIC_API_KEY = 'synthetic-only';
    const fake = fakeCodex("process.stdout.write(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:Object.keys(process.env).join(',')}})+'\\n');");
    try {
        const result = executeAgent(agentAdapters.codex, {
            prompt: 'synthetic task', cwd: process.cwd(), timeoutMs: 1000, home: fake.directory
        }, {approved: true, pathValue: fake.directory});
        assert.equal(result.observation.status, 'PASSED');
        assert.ok(!result.observation.response.includes('SYNTHETIC_API_KEY'));
        assert.ok(result.observation.response.includes('PATH'));
        assert.ok(result.observation.response.includes('HOME'));
    } finally {
        if (previous === undefined) delete process.env.SYNTHETIC_API_KEY;
        else process.env.SYNTHETIC_API_KEY = previous;
        fake.cleanup();
    }
});

test('agent arguments use a writable workspace sandbox and never invoke a shell', () => {
    const args = agentAdapters.codex.buildArgs({prompt: 'synthetic task', cwd: '/tmp/work', timeoutMs: 1000});
    assert.ok(args.includes('workspace-write'));
    assert.ok(args.includes('never'));
    assert.ok(!args.some(value => value === 'sh' || value === 'bash'));
});
