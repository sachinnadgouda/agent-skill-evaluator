import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {commandHelp, rootHelp, validateArgs} from './cli.js';

const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
const target = 'examples/safe-skill';
const invoke = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], {encoding: 'utf8'});

test('ported supported argument forms', () => {
    const forms = [
        ['evaluate', './skill'], ['evaluate', './skill', '--all'], ['evaluate', './skill', '--checks', 'all'],
        ['evaluate', './skill', '--checks', 'functional'], ['evaluate', './skill', '--output', 'result.json'],
        ['evaluate', './skill', '--allow-host-execution'], ['security-scan', './skill', '--strict'],
        ['security-scan', './skills', '--recursive', '--format', 'html', '--output', 'report.html'],
        ['validate', './skill'], ['compare', './skill', '--runs', '3'], ['compare', './skill', '--output', 'result.json'],
        ['benchmark', './skill', '--agent', 'codex', '--project', './project', '--runs', '2', '--allow-agent-execution'],
        ['compare', './skill', '--reference-skill', './previous', '--agent', 'codex', '--project', './project', '--allow-agent-execution']
    ];
    for (const args of forms) assert.doesNotThrow(() => validateArgs(args), args.join(' '));
});

test('ported argument range, missing values, and combinations', () => {
    for (const value of ['0', '101', '1.5', 'many']) {
        assert.throws(() => validateArgs(['evaluate', './skill', '--runs', value]), /--runs must be an integer from 1 to 100/);
    }
    for (const value of ['1', '100']) assert.doesNotThrow(() => validateArgs(['evaluate', './skill', '--runs', value]));
    assert.throws(() => validateArgs(['evaluate', './skill', '--runs', '-1']));
    for (const flag of ['--checks', '--runs', '--format', '--output']) {
        assert.throws(() => validateArgs(['security-scan', './skill', flag, '-h']), new RegExp(`${flag} requires a value`));
    }
    const invalid: Array<[string[], RegExp]> = [
        [['validate', './skill', '--strict'], /only supported by `security scan`/],
        [['evaluate', './skill', '--format', 'html'], /must be json or html/],
        [['evaluate', './skill', '--checks', 'unknown'], /choose all, security/],
        [['compare', './skill', '--recursive'], /only supported by `security scan`/],
        [['security-scan', './skill', '--format'], /requires a value/],
        [['evaluate', './skill', '--checks', 'functional', '--all'], /cannot be combined/],
        [['validate', './skill', '--allow-host-execution'], /only supported by evaluate or compare/],
        [['benchmark', './skill', '--agent', 'unknown'], /requires codex or claude/],
        [['evaluate', './skill', '--allow-agent-execution'], /only supported by benchmark/],
        [['benchmark', './skill', '--project'], /requires a directory path/],
        [['compare', './skill', '--agent', 'codex'], /require --reference-skill/],
        [['compare', './skill', '--reference-skill', './previous', '--agent', 'codex', '--project', './project', '--allow-host-execution'], /not used by agent comparison/]
    ];
    for (const [args, message] of invalid) assert.throws(() => validateArgs(args), message);
});

test('ported help describes defaults, consent, and incomplete status', () => {
    for (const text of ['evaluates agent skills', 'default', '--checks all', 'benchmark <path>', 'Exit codes:', '3  Required evaluation']) assert.ok(rootHelp.includes(text));
    for (const text of ['--all', '--checks', 'skipped/incomplete']) assert.ok(commandHelp('evaluate').includes(text));
    for (const text of ['--agent codex|claude', '--project', '--allow-agent-execution', 'reported incomplete']) assert.ok(commandHelp('benchmark').includes(text));
});

test('process help and version', () => {
    for (const args of [[], ['--help'], ['-h'], ['help'], ['help', 'benchmark'], ['security', '--help'], ['security', 'scan', '--help']]) {
        const result = invoke(...args);
        assert.equal(result.status, 0, result.stderr);
        assert.notEqual(result.stdout.trim(), '');
    }
    assert.match(invoke().stdout, /Usage:/);
    const version = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {version: string}).version;
    for (const flag of ['--version', '-v']) {
        const result = invoke(flag);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, `skill-eval ${version}\n`);
    }
});

test('CLI runs when invoked through a symlink, as with npm link', () => {
    const root = mkdtempSync(join(tmpdir(), 'skill-eval-link-'));
    try {
        const link = join(root, 'skill-eval');
        symlinkSync(cli, link);
        const result = spawnSync(process.execPath, [link, '--help'], {encoding: 'utf8'});
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /Usage:/);
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});

test('invalid process arguments exit 2 without executing checks', () => {
    const invalid = [
        ['unknown'], ['help', 'unknown'], ['security'], ['security', 'other'], ['evaluate'],
        ['evaluate', target, '--unknown'], ['evaluate', target, '--checks', 'invalid'],
        ...['0', '101', '1.5', 'many', '-1'].map(value => ['evaluate', target, '--runs', value]),
        ['evaluate', target, '--all', '--checks', 'security'],
        ['evaluate', target, '--all', '--checks', 'security', '--checks', 'all'],
        ...['--checks', '--runs', '--output'].flatMap(flag => [['evaluate', target, flag], ['evaluate', target, flag, '-h'], ['evaluate', target, flag, '--help']]),
        ['security', 'scan', target, '--format', '-h'],
        ['benchmark', target, '--project', '-h'],
        ['compare', target, '--reference-skill', '-h'],
        ['validate', 'examples/nonexistent-skill']
    ];
    for (const args of invalid) {
        const result = invoke(...args);
        assert.equal(result.status, 2, `${args.join(' ')}: ${result.stdout} ${result.stderr}`);
        assert.notEqual(result.stderr.trim(), '');
    }
});

test('actual process exits distinguish success, failures, incomplete and malformed configuration', () => {
    assert.equal(invoke('validate', target).status, 0);
    assert.equal(invoke('security', 'scan', 'examples/insecure-skills/prompt-injection', '--strict').status, 1);
    assert.equal(invoke('evaluate', target).status, 3);
    const dir = mkdtempSync(join(tmpdir(), 'skill-eval-cli-'));
    try {
        writeFileSync(join(dir, 'SKILL.md'), '---\nname: test\ndescription: test\n---\n');
        writeFileSync(join(dir, 'eval.json'), '{');
        assert.equal(invoke('evaluate', dir).status, 2);
    } finally {
        rmSync(dir, {recursive: true, force: true});
    }
});
