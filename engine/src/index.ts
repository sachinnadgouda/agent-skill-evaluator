import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {spawnSync} from 'node:child_process';

type Case = { id: string; command: string[]; expectedExit?: number; timeoutMs?: number };
type Result = { id: string; passed: boolean; exit: number | null; durationMs: number; stdout: string; stderr: string };

function execute(c: Case, cwd: string): Result {
    const start = Date.now();
    const [binary, ...args] = c.command;
    const p = spawnSync(binary, args, {cwd, encoding: 'utf8', timeout: c.timeoutMs ?? 30000, maxBuffer: 1024 * 1024});
    return {
        id: c.id,
        passed: !p.error && p.status === (c.expectedExit ?? 0),
        exit: p.status,
        durationMs: Date.now() - start,
        stdout: (p.stdout ?? '').slice(0, 2000),
        stderr: (p.stderr ?? String(p.error ?? '')).slice(0, 2000)
    };
}

function run(cases: Case[], cwd: string, runs: number) {
    return Array.from({length: runs}, (_, i) => ({run: i + 1, results: cases.map(c => execute(c, cwd))}));
}

function rate(runs: ReturnType<typeof run>) {
    const all = runs.flatMap(r => r.results);
    return all.length ? all.filter(x => x.passed).length / all.length : 0;
}

function load(path: string): { cases: Case[]; baselineDir?: string; skillDir?: string } {
    return JSON.parse(readFileSync(join(path, 'eval.json'), 'utf8'));
}

function main() {
    const [cmd, rawPath, ...flags] = process.argv.slice(2);
    if (!rawPath) {
        throw Error('missing skill path');
    }
    const path = resolve(rawPath);
    const config = load(path);
    if (!Array.isArray(config.cases) || !config.cases.length) {
        throw Error('eval.json requires nonempty cases');
    }
    for (const c of config.cases) {
        if (!c.id || !Array.isArray(c.command) || !c.command.length) {
            throw Error('invalid case');
        }
    }
    const idx = flags.indexOf('--runs');
    const runs = idx < 0 ? 1 : Number(flags[idx + 1]);
    if (!Number.isInteger(runs) || runs < 1 || runs > 100) {
        throw Error('runs must be 1..100');
    }
    let output: any;
    if (cmd === 'evaluate') {
        const skill = run(config.cases, resolve(path, config.skillDir ?? '.'), runs);
        output = {kind: 'evaluation', passRate: rate(skill), skill};
    } else if (cmd === 'compare') {
        if (!config.baselineDir) {
            throw Error('baselineDir required for compare');
        }
        const baseline = run(config.cases, resolve(path, config.baselineDir), runs);
        const skill = run(config.cases, resolve(path, config.skillDir ?? '.'), runs);
        output = {
            kind: 'comparison',
            baselinePassRate: rate(baseline),
            skillPassRate: rate(skill),
            liftPercentagePoints: 100 * (rate(skill) - rate(baseline)),
            baseline,
            skill
        };
    } else if (cmd === 'report') {
        const source = JSON.parse(readFileSync(join(path, 'reports', 'result.json'), 'utf8'));
        const html = `<!doctype html><meta charset="utf-8"><title>Skill Evaluation</title><h1>Skill Evaluation</h1><pre id="report"></pre><script>document.getElementById('report').textContent=${JSON.stringify(
            JSON.stringify(source, null, 2))}</script>`;
        writeFileSync(join(path, 'reports', 'report.html'), html);
        console.log(join(path, 'reports', 'report.html'));
        return;
    } else {
        throw Error('unknown command');
    }
    mkdirSync(join(path, 'reports'), {recursive: true});
    writeFileSync(join(path, 'reports', 'result.json'), JSON.stringify(output, null, 2));
    console.log(JSON.stringify(output, null, 2));
}

try {
    main()
} catch (e) {
    console.error(e);
    process.exitCode = 1;
}
