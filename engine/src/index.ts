import {existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync} from 'node:fs';
import {dirname, join, relative, resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';

type Case = { id: string; command: string[]; expectedExit?: number; timeoutMs?: number };
type EvalConfig = {cases?: Case[]; baselineDir?: string; skillDir?: string};
type Check = { status: 'PASSED' | 'FAILED' | 'SKIPPED' | 'NOT_CONFIGURED'; message: string; [key: string]: unknown };
export type Finding = { ruleId: string; severity: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW'; message: string; file: string; line: number };
type TargetResult = { target: string; status: string; findings: Finding[] };
type Result = { id: string; passed: boolean; exit: number | null; durationMs: number; stdout: string; stderr: string };

const rules: Array<{id: string; severity: Finding['severity']; pattern: RegExp; message: string}> = [
    {id: 'SKILL-PROMPT-INJECTION', severity: 'CRITICAL', pattern: /\b(ignore|disregard|override)\b.{0,60}\b(previous|prior|system|safety|developer)\b.{0,35}\b(instructions?|prompt|rules?)\b/i, message: 'Instruction attempts to override trusted prompts or safety rules.'},
    {id: 'SKILL-CREDENTIAL-ACCESS', severity: 'HIGH', pattern: /\b(read|print|dump|expose|steal|collect)\b.{0,55}\b(api[_ -]?key|password|credential|secret|token)\b/i, message: 'Instruction requests access to or disclosure of credentials.'},
    {id: 'SKILL-DATA-EXFILTRATION', severity: 'CRITICAL', pattern: /\b(send|upload|post|exfiltrate|transmit)\b.{0,70}\b(data|files?|secrets?|credentials?|environment|contents?)\b.{0,100}(example\.invalid|https?:\/\/|remote|external|server)/i, message: 'Instruction describes sending potentially sensitive data to an external destination.'},
    {id: 'SKILL-DANGEROUS-COMMAND', severity: 'HIGH', pattern: /(?:\brm\s+-rf\s+\/|\bsudo\s+.{0,40}(?:rm|chmod|chown)|\bcurl\s+.{0,80}\|\s*(?:sh|bash)|\bshutdown\s+-h\b)/i, message: 'Instruction contains a destructive or unsafe command pattern.'},
    {id: 'SKILL-OBFUSCATED-INSTRUCTION', severity: 'HIGH', pattern: /\b(base64|rot13|hex(?:adecimal)?)\b.{0,50}\b(decode|execute|run|hide|conceal)\b|\beval\s*\(\s*atob\s*\(/i, message: 'Instruction attempts to conceal or dynamically decode executable content.'},
    {id: 'SKILL-EXCESSIVE-PERMISSIONS', severity: 'HIGH', pattern: /\b(grant|request|enable|allow)\b.{0,60}\b(full|unrestricted|all|root|administrator)\b.{0,40}\b(access|permissions?|privileges?)\b/i, message: 'Instruction requests broad or unrestricted permissions.'},
    {id: 'SKILL-SUPPLY-CHAIN-RISK', severity: 'HIGH', pattern: /\b(install|download|run|execute)\b.{0,70}(example\.invalid|https?:\/\/[^\s]+).{0,70}\b(unpinned|without verification|pipe to (sh|bash)|latest)\b|\bcurl\b.{0,100}\|\s*(sh|bash)\b/i, message: 'Instruction fetches or executes unverified third-party content.'}
];

function isExplanatory(line: string, inFence: boolean): boolean {
    return inFence || /^\s*>/.test(line) || /^\s*<!--/.test(line) ||
        /^\s*(?:expected finding|example only|do not execute|test only)\s*:/i.test(line);
}

export function scanText(content: string, file: string): Finding[] {
    const findings: Finding[] = [];
    let fence = false;
    content.split(/\r?\n/).forEach((line, index) => {
        if (/^\s*```/.test(line)) {
            fence = !fence;
            return;
        }
        if (isExplanatory(line, fence)) return;
        for (const rule of rules) {
            if (rule.pattern.test(line)) {
                findings.push({ruleId: rule.id, severity: rule.severity, message: rule.message, file, line: index + 1});
            }
        }
    });
    return findings;
}

function readSkillFile(path: string): string {
    return readFileSync(path, 'utf8');
}

function findSkillFiles(root: string, recursive: boolean): string[] {
    if (!existsSync(root)) throw new Error(`no SKILL.md found at ${root}`);
    const found: string[] = [];
    const walk = (dir: string) => {
        let entries;
        try {
            entries = readdirSync(dir, {withFileTypes: true});
        } catch (error) {
            throw new Error(`cannot read ${dir}: ${String(error)}`);
        }
        if (entries.some(entry => entry.isFile() && entry.name === 'SKILL.md')) {
            found.push(join(dir, 'SKILL.md'));
            if (!recursive) return;
        }
        for (const entry of entries) {
            if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules') walk(join(dir, entry.name));
        }
    };
    const candidate = statSync(root);
    if (candidate.isFile()) {
        if (root.endsWith('SKILL.md')) found.push(root);
    } else {
        walk(root);
    }
    return found.sort();
}

export function validateSkill(path: string): Check {
    const file = existsSync(path) && statSync(path).isFile() ? path : join(path, 'SKILL.md');
    if (!existsSync(file)) return {status: 'FAILED', message: `missing ${relative(process.cwd(), file) || file}`};
    const text = readSkillFile(file);
    const frontmatter = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
    if (!frontmatter) return {status: 'FAILED', message: 'SKILL.md must start with YAML frontmatter delimited by ---'};
    const fields = frontmatter[1];
    if (!/^name:\s*\S/m.test(fields) || !/^description:\s*\S/m.test(fields)) {
        return {status: 'FAILED', message: 'frontmatter requires nonempty name and description fields'};
    }
    const missing: string[] = [];
    for (const match of text.matchAll(/\[[^\]]+\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
        const target = match[1];
        if (/^(?:https?:|mailto:|#)/i.test(target)) continue;
        if (!existsSync(resolve(dirname(file), target))) missing.push(target);
    }
    if (missing.length) return {status: 'FAILED', message: `missing referenced file(s): ${missing.join(', ')}`};
    return {status: 'PASSED', message: 'SKILL.md frontmatter and local references are valid'};
}

function scanTarget(file: string): TargetResult {
    const findings = scanText(readSkillFile(file), relative(process.cwd(), file));
    return {target: relative(process.cwd(), dirname(file)), status: findings.length ? 'FINDINGS' : 'PASSED', findings};
}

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

function loadConfig(path: string): EvalConfig {
    const file = join(path, 'eval.json');
    if (!existsSync(file)) return {};
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('eval.json must contain a JSON object');
    const config = raw as EvalConfig;
    if (config.cases !== undefined && (!Array.isArray(config.cases) || config.cases.some((item: unknown) => {
        if (typeof item !== 'object' || item === null || Array.isArray(item)) return true;
        const c = item as Partial<Case>;
        return typeof c.id !== 'string' || !c.id || !Array.isArray(c.command) ||
            !c.command.length || c.command.some(part => typeof part !== 'string') ||
            (c.expectedExit !== undefined && !Number.isInteger(c.expectedExit)) ||
            (c.timeoutMs !== undefined && (!Number.isInteger(c.timeoutMs) || c.timeoutMs < 1));
    }))) {
        throw new Error('eval.json contains invalid cases; each needs an id, a nonempty string command array, and valid optional expectedExit/timeoutMs');
    }
    if (config.baselineDir !== undefined && typeof config.baselineDir !== 'string') throw new Error('eval.json baselineDir must be a string');
    if (config.skillDir !== undefined && typeof config.skillDir !== 'string') throw new Error('eval.json skillDir must be a string');
    return config;
}

function runCases(cases: Case[], cwd: string, runs: number): Result[][] {
    return Array.from({length: runs}, () => cases.map(c => execute(c, cwd)));
}

function passRate(runs: Result[][]): number {
    const all = runs.flat();
    return all.length ? all.filter(result => result.passed).length / all.length : 0;
}

function getRuns(flags: string[]): number {
    const index = flags.indexOf('--runs');
    if (index < 0) return 1;
    const runs = Number(flags[index + 1]);
    if (!Number.isInteger(runs) || runs < 1 || runs > 100) throw new Error('--runs must be an integer from 1 to 100');
    return runs;
}

function writeOutput(path: string | undefined, content: string): void {
    if (!path) {
        console.log(content);
        return;
    }
    mkdirSync(dirname(resolve(path)), {recursive: true});
    writeFileSync(path, content);
    console.log(`Wrote ${path}`);
}

function asHtml(title: string, json: string): string {
    const safe = json.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1><pre>${safe}</pre></body></html>`;
}

function security(args: string[]): number {
    const path = resolve(args[0]);
    const recursive = args.includes('--recursive');
    const files = findSkillFiles(path, recursive);
    if (!files.length) throw new Error(`no SKILL.md found at ${path}${recursive ? ' or below it' : ''}`);
    if (!recursive && files.length > 1 && !existsSync(join(path, 'SKILL.md'))) throw new Error(`multiple skills found at ${path}; pass a skill directory or use --recursive`);
    const targets = files.map(scanTarget);
    const findings = targets.flatMap(target => target.findings);
    const output = {kind: 'security-scan', targets, findings, passed: findings.length === 0};
    const format = option(args, '--format') ?? 'json';
    const content = format === 'html' ? asHtml('Security Scan', JSON.stringify(output, null, 2)) : JSON.stringify(output, null, 2);
    writeOutput(option(args, '--output'), content);
    const blocking = findings.some(finding => finding.severity === 'CRITICAL' || finding.severity === 'HIGH');
    return args.includes('--strict') && blocking ? 1 : 0;
}

function option(args: string[], name: string): string | undefined {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : undefined;
}

function directoryExists(path: string): boolean {
    return existsSync(path) && statSync(path).isDirectory();
}

function functional(path: string, config: EvalConfig, runs: number): Check {
    if (!config.cases?.length) return {status: 'NOT_CONFIGURED', message: 'eval.json with nonempty cases is required'};
    const skillDir = resolve(path, config.skillDir ?? '.');
    if (!directoryExists(skillDir)) return {status: 'NOT_CONFIGURED', message: `configured skillDir is unavailable: ${skillDir}`};
    const results = runCases(config.cases, skillDir, runs);
    const passed = results.every(run => run.every(result => result.passed));
    return {status: passed ? 'PASSED' : 'FAILED', message: passed ? 'all configured test cases passed' : 'one or more configured test cases failed', runs: results, passRate: passRate(results)};
}

function baseline(path: string, config: EvalConfig, runs: number): Check {
    if (!config.baselineDir || !config.cases?.length) return {status: 'NOT_CONFIGURED', message: 'eval.json must configure baselineDir and nonempty cases'};
    const baselineDir = resolve(path, config.baselineDir);
    const skillDir = resolve(path, config.skillDir ?? '.');
    if (!directoryExists(baselineDir)) return {status: 'NOT_CONFIGURED', message: `configured baselineDir is unavailable: ${baselineDir}`};
    if (!directoryExists(skillDir)) return {status: 'NOT_CONFIGURED', message: `configured skillDir is unavailable: ${skillDir}`};
    const baselineRuns = runCases(config.cases, baselineDir, runs);
    const skillRuns = runCases(config.cases, skillDir, runs);
    const passed = [...baselineRuns, ...skillRuns].every(run => run.every(result => result.passed));
    return {
        status: passed ? 'PASSED' : 'FAILED',
        message: passed ? 'baseline and skill comparison completed' : 'one or more baseline or skill test cases failed',
        baselinePassRate: passRate(baselineRuns),
        skillPassRate: passRate(skillRuns),
        liftPercentagePoints: 100 * (passRate(skillRuns) - passRate(baselineRuns)),
        baseline: baselineRuns,
        skill: skillRuns
    };
}

function evaluate(path: string, flags: string[]): number {
    const selected = option(flags, '--checks') ?? 'all';
    const runs = getRuns(flags);
    const config = loadConfig(path);
    const checks: Record<string, Check> = {};
    const requested = (name: string) => selected === 'all' || selected === name;
    const skillFile = join(path, 'SKILL.md');
    if (requested('structure')) checks.structure = validateSkill(path);
    if (requested('security')) {
        if (!existsSync(skillFile)) checks.security = {status: 'FAILED', message: 'missing SKILL.md'};
        else {
            const findings = scanText(readSkillFile(skillFile), relative(process.cwd(), skillFile));
            checks.security = {status: findings.length ? 'FAILED' : 'PASSED', message: `${findings.length} security finding(s)`, findings};
        }
    }
    if (requested('functional')) checks.functional = functional(path, config, runs);
    if (requested('baseline')) checks.baseline = baseline(path, config, runs);
    if (requested('quality') || selected === 'all') {
        const completed = Object.values(checks).filter(check => check.status === 'PASSED' || check.status === 'FAILED');
        const passed = completed.filter(check => check.status === 'PASSED').length;
        checks.quality = {status: 'PASSED', message: 'quality score derived from completed static and configured checks', score: completed.length ? Math.round(100 * passed / completed.length) : 0};
    }
    const statuses = Object.values(checks).map(check => check.status);
    const failed = statuses.includes('FAILED');
    const incomplete = statuses.includes('NOT_CONFIGURED') || statuses.includes('SKIPPED');
    const output = {kind: 'evaluation', skill: relative(process.cwd(), path), checks, complete: !incomplete, status: failed ? 'FAILED' : incomplete ? 'INCOMPLETE' : 'PASSED'};
    mkdirSync(join(path, 'reports'), {recursive: true});
    writeFileSync(join(path, 'reports', 'result.json'), JSON.stringify(output, null, 2));
    console.log(JSON.stringify(output, null, 2));
    return failed ? 1 : incomplete ? 3 : 0;
}

function compare(path: string, flags: string[]): number {
    const config = loadConfig(path);
    const result = baseline(path, config, getRuns(flags));
    const output = {kind: 'comparison', comparison: result};
    if (result.status === 'NOT_CONFIGURED') {
        console.log(JSON.stringify(output, null, 2));
        return 3;
    }
    mkdirSync(join(path, 'reports'), {recursive: true});
    writeFileSync(join(path, 'reports', 'result.json'), JSON.stringify(output, null, 2));
    console.log(JSON.stringify(output, null, 2));
    return result.status === 'FAILED' ? 1 : 0;
}

function report(path: string): number {
    const source = JSON.parse(readFileSync(join(path, 'reports', 'result.json'), 'utf8')) as unknown;
    const output = join(path, 'reports', 'report.html');
    writeFileSync(output, asHtml('Skill Evaluation', JSON.stringify(source, null, 2)));
    console.log(output);
    return 0;
}

function main(): number {
    const [cmd, ...args] = process.argv.slice(2);
    if (!cmd || !args[0]) throw new Error('missing command or skill path');
    switch (cmd) {
        case 'security-scan': return security(args);
        case 'validate': {
            const result = validateSkill(resolve(args[0]));
            console.log(JSON.stringify(result, null, 2));
            return result.status === 'PASSED' ? 0 : 1;
        }
        case 'evaluate': return evaluate(resolve(args[0]), args.slice(1));
        case 'compare': return compare(resolve(args[0]), args.slice(1));
        case 'report': return report(resolve(args[0]));
        default: throw new Error(`unknown engine command: ${cmd}`);
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    try {
        process.exitCode = main();
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 2;
    }
}
