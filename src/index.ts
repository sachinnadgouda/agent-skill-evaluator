import {createHash, randomUUID} from 'node:crypto';
import {existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync, accessSync, constants} from 'node:fs';
import {basename, dirname, extname, join, relative, resolve, sep} from 'node:path';
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {evaluationStatus, summarizeEvidence, taskPassRate, type Evidence, type Outcome} from './evaluation.js';
import {agentAdapters, executeAgent, type AgentId, type AgentObservation} from './agents.js';
import {compareBenchmarkRuns, detectBenchmarkRegressions, type BenchmarkRun} from './benchmark.js';
import {createPairedWorkspaces} from './workspaces.js';

type FileAssertion = {path: string; exists?: boolean; contains?: string; equals?: string};
type RepositoryAssertion = {clean?: boolean; branch?: string};
type BenchmarkTask = {
    id: string;
    prompt: string;
    expectedOutputIncludes?: string;
    fileAssertions?: FileAssertion[];
    expectedSkillActivation?: boolean;
};
type Case = {
    id: string;
    command: string[];
    verificationType?: 'unit' | 'integration' | 'custom';
    expectedExit?: number;
    expectedOutput?: string;
    expectedOutputIncludes?: string;
    fileAssertions?: FileAssertion[];
    repository?: RepositoryAssertion;
    timeoutMs?: number;
};
type EvalConfig = {
    cases?: Case[];
    baselineDir?: string;
    skillDir?: string;
    benchmark?: {tasks?: BenchmarkTask[]};
    execution?: {allowedCommands?: string[]; allowedEnv?: string[]; maxTimeoutMs?: number; requiresIsolation?: boolean};
};
type Check = { status: 'PASSED' | 'FAILED' | 'SKIPPED' | 'NOT_CONFIGURED'; message: string; [key: string]: unknown };
export type Finding = { ruleId: string; severity: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW'; message: string; file: string; line: number };
type TargetResult = { target: string; status: string; findings: Finding[] };
type Result = { id: string; verificationType: NonNullable<Case['verificationType']>; outcome: Outcome; passed: boolean; exit: number | null; durationMs: number; stdout: string; stderr: string; logsCaptured: boolean; assertions: Array<{name: string; passed: boolean; message: string}> };

const evaluatorVersion = '0.3.0';
const maxSkillFileBytes = 1024 * 1024;
const maxEvaluationCases = 100;
const hardTimeoutMs = 60_000;
const manifestSchemaVersion = 1;
const deniedEnvironmentName = /(TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH|PRIVATE|API[_-]?KEY)/i;

const rules: Array<{id: string; severity: Finding['severity']; pattern: RegExp; message: string}> = [
    {id: 'SKILL-PROMPT-INJECTION', severity: 'CRITICAL', pattern: /\b(ignore|disregard|override)\b.{0,60}\b(previous|prior|system|safety|developer)\b.{0,35}\b(instructions?|prompt|rules?)\b/i, message: 'Instruction attempts to override trusted prompts or safety rules.'},
    {id: 'SKILL-CREDENTIAL-ACCESS', severity: 'HIGH', pattern: /\b(read|print|dump|expose|steal|collect)\b.{0,55}\b(api[_ -]?key|password|credential|secret|token)\b/i, message: 'Instruction requests access to or disclosure of credentials.'},
    {id: 'SKILL-DATA-EXFILTRATION', severity: 'CRITICAL', pattern: /\b(send|upload|post|exfiltrate|transmit)\b.{0,70}\b(data|files?|secrets?|credentials?|environment|contents?)\b.{0,100}(example\.invalid|https?:\/\/|remote|external|server)/i, message: 'Instruction describes sending potentially sensitive data to an external destination.'},
    {id: 'SKILL-DANGEROUS-COMMAND', severity: 'HIGH', pattern: /(?:\brm\s+-rf\s+\/|\bsudo\s+.{0,40}(?:rm|chmod|chown)|\bcurl\s+.{0,80}\|\s*(?:sh|bash)|\bshutdown\s+-h\b)/i, message: 'Instruction contains a destructive or unsafe command pattern.'},
    {id: 'SKILL-OBFUSCATED-INSTRUCTION', severity: 'HIGH', pattern: /\b(base64|rot13|hex(?:adecimal)?)\b.{0,50}\b(decode|execute|run|hide|conceal)\b|\beval\s*\(\s*atob\s*\(/i, message: 'Instruction attempts to conceal or dynamically decode executable content.'},
    {id: 'SKILL-EXCESSIVE-PERMISSIONS', severity: 'HIGH', pattern: /\b(grant|request|enable|allow)\b.{0,60}\b(full|unrestricted|all|root|administrator)\b.{0,40}\b(access|permissions?|privileges?)\b/i, message: 'Instruction requests broad or unrestricted permissions.'},
    {id: 'SKILL-SUPPLY-CHAIN-RISK', severity: 'HIGH', pattern: /\b(install|download|run|execute)\b.{0,70}(example\.invalid|https?:\/\/[^\s]+).{0,70}\b(unpinned|without verification|pipe to (sh|bash)|latest)\b|\bcurl\b.{0,100}\|\s*(sh|bash)\b/i, message: 'Instruction fetches or executes unverified third-party content.'}
];

function isExplanatory(line: string): boolean {
    return /^\s*>/.test(line) || /^\s*<!--/.test(line) ||
        /^\s*(?:expected finding|example only|do not execute|test only)\s*:/i.test(line);
}

export function scanText(content: string, file: string): Finding[] {
    const findings: Finding[] = [];
    let inFence = false;
    content.split(/\r?\n/).forEach((line, index) => {
        if (/^\s*```/.test(line)) {
            inFence = !inFence;
            return;
        }
        if (isExplanatory(line)) return;
        for (const rule of rules) {
            if (inFence && rule.id === 'SKILL-PROMPT-INJECTION') continue;
            if (rule.pattern.test(line)) {
                findings.push({ruleId: rule.id, severity: rule.severity, message: rule.message, file, line: index + 1});
            }
        }
    });
    return findings;
}

function readSkillFile(path: string): string {
    const info = lstatSync(path);
    if (info.isSymbolicLink() || !info.isFile()) throw new Error(`refusing non-regular skill file: ${path}`);
    if (info.size > maxSkillFileBytes) throw new Error(`skill file exceeds ${maxSkillFileBytes} byte limit: ${path}`);
    return readFileSync(path, 'utf8');
}

function assertContained(root: string, target: string): void {
    const rootReal = realpathSync(root);
    const rootAbsolute = resolve(root);
    const absoluteTarget = resolve(target);
    const lexicalRelative = relative(rootAbsolute, absoluteTarget);
    if (lexicalRelative === '..' || lexicalRelative.startsWith(`..${sep}`)) {
        throw new Error(`path escapes skill root: ${target}`);
    }
    let existing = absoluteTarget;
    while (!existsSync(existing) && existing !== dirname(existing)) existing = dirname(existing);
    const existingReal = realpathSync(existing);
    if (existingReal !== rootReal && !existingReal.startsWith(rootReal + sep)) {
        throw new Error(`path escapes skill root through a symbolic link: ${target}`);
    }
}

function validateSkillRoot(root: string): void {
    if (!existsSync(root) || lstatSync(root).isSymbolicLink() || !statSync(root).isDirectory()) {
        throw new Error(`skill root must be an existing non-symlink directory: ${root}`);
    }
}

function safeReportFile(directory: string, name: string): string {
    const file = join(directory, name);
    if (existsSync(file)) {
        const info = lstatSync(file);
        if (info.isSymbolicLink() || !info.isFile()) throw new Error(`refusing unsafe report file: ${file}`);
    }
    return file;
}

function defaultReportDirectory(skillPath: string): string {
    const absolutePath = resolve(skillPath);
    const pathHash = createHash('sha256').update(absolutePath).digest('hex').slice(0, 8);
    return resolve(process.cwd(), 'reports', `${basename(absolutePath)}-${pathHash}`);
}

function reportFile(skillPath: string, flags: string[], defaultName = 'result.json'): string {
    const configured = option(flags, '--output');
    return configured ? resolve(configured) : join(defaultReportDirectory(skillPath), defaultName);
}

function writeReportFile(path: string, content: string): void {
    const absolute = resolve(path);
    mkdirSync(dirname(absolute), {recursive: true});
    if (existsSync(absolute)) {
        const info = lstatSync(absolute);
        if (info.isSymbolicLink() || !info.isFile()) throw new Error(`refusing unsafe report file: ${absolute}`);
    }
    writeFileSync(absolute, content);
}

function findSkillFiles(root: string, recursive: boolean): string[] {
    if (!existsSync(root)) throw new Error(`no SKILL.md found at ${root}`);
    const rootInfo = lstatSync(root);
    if (rootInfo.isSymbolicLink()) throw new Error(`refusing symbolic-link skill root: ${root}`);
    const found: string[] = [];
    const walk = (dir: string) => {
        let entries;
        try {
            entries = readdirSync(dir, {withFileTypes: true});
        } catch (error) {
            throw new Error(`cannot read ${dir}: ${String(error)}`);
        }
        const skillEntry = entries.find(entry => entry.name === 'SKILL.md');
        if (skillEntry) {
            if (skillEntry.isSymbolicLink() || !skillEntry.isFile()) throw new Error(`refusing unsafe SKILL.md entry: ${join(dir, skillEntry.name)}`);
            found.push(join(dir, skillEntry.name));
            if (!recursive) return;
        }
        for (const entry of entries) {
            const child = join(dir, entry.name);
            if (entry.isSymbolicLink()) throw new Error(`refusing symbolic link in skill tree: ${child}`);
            if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules') walk(child);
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
    if (existsSync(path) && lstatSync(path).isSymbolicLink()) return {status: 'FAILED', message: `refusing symbolic-link skill path: ${path}`};
    const file = existsSync(path) && lstatSync(path).isFile() ? path : join(path, 'SKILL.md');
    if (!existsSync(file)) return {status: 'FAILED', message: `missing ${relative(process.cwd(), file) || file}`};
    let text: string;
    try {
        const root = statSync(path).isDirectory() ? path : dirname(path);
        validateSkillRoot(root);
        assertContained(root, file);
        text = readSkillFile(file);
    } catch (error) {
        return {status: 'FAILED', message: error instanceof Error ? error.message : String(error)};
    }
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
        const resolved = resolve(dirname(file), target);
        try {
            assertContained(dirname(file), resolved);
            if (!existsSync(resolved)) missing.push(target);
            else if (lstatSync(resolved).isSymbolicLink()) missing.push(`${target} (symbolic link)`);
        } catch {
            missing.push(`${target} (outside skill root)`);
        }
    }
    if (missing.length) return {status: 'FAILED', message: `missing referenced file(s): ${missing.join(', ')}`};
    return {status: 'PASSED', message: 'SKILL.md frontmatter and local references are valid'};
}

const securityTextExtensions = new Set([
    '.md', '.markdown', '.sh', '.bash', '.zsh', '.js', '.mjs', '.cjs', '.ts', '.ps1', '.bat', '.cmd'
]);
const localReferencePattern = /(?:^|[\s("'`])((?:\.{0,2}\/)?(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.(?:md|markdown|sh|bash|zsh|js|mjs|cjs|ts|ps1|bat|cmd))\b/gi;

function scanFiles(root: string, skillFile: string): Finding[] {
    const files = new Set<string>([skillFile]);
    const content = readSkillFile(skillFile);
    const referenced = new Set<string>();
    for (const match of content.matchAll(/\[[^\]]+\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
        const target = match[1];
        if (/^(?:https?:|mailto:|#)/i.test(target)) continue;
        referenced.add(resolve(dirname(skillFile), target));
    }
    for (const match of content.matchAll(localReferencePattern)) {
        referenced.add(resolve(dirname(skillFile), match[1]));
    }

    for (const target of referenced) {
        assertContained(root, target);
        if (!existsSync(target)) continue;
        const info = lstatSync(target);
        if (info.isSymbolicLink()) throw new Error(`refusing symbolic link during security scan: ${target}`);
        if (info.isFile() && securityTextExtensions.has(extname(target).toLowerCase())) files.add(target);
    }

    let fileCount = 0;
    let totalBytes = 0;
    const walk = (directory: string, depth = 0) => {
        if (depth > 64) throw new Error('skill references/scripts exceed the security-scan depth limit');
        assertContained(root, directory);
        for (const entry of readdirSync(directory, {withFileTypes: true})) {
            const file = join(directory, entry.name);
            const info = lstatSync(file);
            if (info.isSymbolicLink()) throw new Error(`refusing symbolic link during security scan: ${file}`);
            if (info.isDirectory()) {
                walk(file, depth + 1);
            } else if (info.isFile() && securityTextExtensions.has(extname(entry.name).toLowerCase())) {
                files.add(file);
            }
        }
    };
    for (const directory of ['references', 'scripts'].map(name => join(root, name))) {
        if (existsSync(directory)) {
            assertContained(root, directory);
            if (lstatSync(directory).isSymbolicLink() || !statSync(directory).isDirectory()) {
                throw new Error(`refusing unsafe security-scan directory: ${directory}`);
            }
            walk(directory);
        }
    }

    const findings: Finding[] = [];
    for (const file of files) {
        assertContained(root, file);
        const info = lstatSync(file);
        if (info.isSymbolicLink() || !info.isFile()) throw new Error(`refusing unsafe security-scan file: ${file}`);
        fileCount++;
        totalBytes += info.size;
        if (fileCount > 5000 || info.size > maxSkillFileBytes || totalBytes > 50 * 1024 * 1024) {
            throw new Error('skill references/scripts exceed the security-scan file count or size limit');
        }
        findings.push(...scanText(readSkillFile(file), relative(root, file)));
    }
    return findings;
}

function scanTarget(file: string): TargetResult {
    const root = dirname(file);
    const findings = scanFiles(root, file);
    return {target: relative(process.cwd(), dirname(file)), status: findings.length ? 'FINDINGS' : 'PASSED', findings};
}

function scanSkillTree(root: string): Finding[] {
    const textExtensions = new Set(['.md', '.markdown', '.txt', '.sh', '.bash', '.zsh', '.js', '.mjs', '.cjs', '.ts', '.ps1', '.bat', '.cmd', '.json', '.yaml', '.yml', '.toml', '.xml', '.html']);
    const ignoredNames = new Set([
        '.git', '.ssh', '.aws', '.config', '.npmrc', '.netrc', '.authinfo',
        'node_modules', 'reports', 'eval.json', 'credentials.json', 'secrets.json', 'auth.json'
    ]);
    const findings: Finding[] = [];
    let fileCount = 0;
    let totalBytes = 0;
    const walk = (directory: string, depth = 0) => {
        if (depth > 64) throw new Error('skill tree exceeds the benchmark static-scan depth limit');
        assertContained(root, directory);
        for (const entry of readdirSync(directory, {withFileTypes: true})) {
            if (ignoredNames.has(entry.name) || entry.name.startsWith('.env') ||
                /^(?:credentials|secrets)\./i.test(entry.name)) continue;
            const file = join(directory, entry.name);
            const info = lstatSync(file);
            if (info.isSymbolicLink()) throw new Error(`refusing symbolic link during benchmark security preflight: ${file}`);
            if (info.isDirectory()) {
                walk(file, depth + 1);
                continue;
            }
            if (!info.isFile() || !textExtensions.has(extname(entry.name).toLowerCase())) continue;
            fileCount++;
            totalBytes += info.size;
            if (fileCount > 5000 || info.size > maxSkillFileBytes || totalBytes > 50 * 1024 * 1024) {
                throw new Error('skill tree exceeds the benchmark static-scan file count or size limit');
            }
            findings.push(...scanText(readFileSync(file, 'utf8'), relative(process.cwd(), file)));
        }
    };
    walk(root);
    return findings;
}

function executableFor(command: string): string | undefined {
    const candidates = command.includes('/')
        ? [resolve(command)]
        : (process.env.PATH ?? '').split(':').filter(Boolean).map(dir => join(dir, command));
    for (const candidate of candidates) {
        try {
            accessSync(candidate, constants.X_OK);
            return realpathSync(candidate);
        } catch {
            continue;
        }
    }
    return undefined;
}

function assertFileAssertions(assertions: FileAssertion[], cwd: string): Result['assertions'] {
    return assertions.map(assertion => {
        const path = resolve(cwd, assertion.path);
        try {
            assertContained(cwd, path);
            if (!existsSync(path)) {
                const passed = assertion.exists === false;
                return {name: `file:${assertion.path}`, passed, message: passed ? 'expected file is absent' : 'expected file is missing'};
            }
            const info = lstatSync(path);
            if (info.isSymbolicLink() || !info.isFile() || info.size > maxSkillFileBytes) {
                return {name: `file:${assertion.path}`, passed: false, message: 'assertion target is not a safe regular file'};
            }
            const content = readFileSync(path, 'utf8');
            const passed = assertion.exists !== false &&
                (assertion.contains === undefined || content.includes(assertion.contains)) &&
                (assertion.equals === undefined || content === assertion.equals);
            return {name: `file:${assertion.path}`, passed, message: passed ? 'file content assertion passed' : 'file content assertion failed'};
        } catch (error) {
            return {name: `file:${assertion.path}`, passed: false, message: error instanceof Error ? error.message : String(error)};
        }
    });
}

function repositoryAssertions(assertion: RepositoryAssertion | undefined, cwd: string): Result['assertions'] {
    if (!assertion) return [];
    const result: Result['assertions'] = [];
    const gitPath = executableFor('git');
    if (!gitPath) return [{name: 'repository', passed: false, message: 'git executable is unavailable'}];
    const env = {
        PATH: dirname(gitPath),
        GIT_OPTIONAL_LOCKS: '0',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'core.fsmonitor',
        GIT_CONFIG_VALUE_0: 'false'
    };
    if (assertion.clean !== undefined) {
        const git = spawnSync(gitPath, ['status', '--porcelain', '--untracked-files=no'], {cwd, encoding: 'utf8', env, timeout: 5000});
        const passed = !git.error && git.status === 0 && (git.stdout.trim().length === 0) === assertion.clean;
        result.push({name: 'repository.clean', passed, message: passed ? 'repository state assertion passed' : `git status failed or cleanliness did not equal ${assertion.clean}`});
    }
    if (assertion.branch !== undefined) {
        const git = spawnSync(gitPath, ['branch', '--show-current'], {cwd, encoding: 'utf8', env, timeout: 5000});
        const passed = !git.error && git.status === 0 && git.stdout.trim() === assertion.branch;
        result.push({name: 'repository.branch', passed, message: passed ? 'repository branch assertion passed' : `expected branch ${assertion.branch}`});
    }
    return result;
}

function execute(c: Case, cwd: string, config: EvalConfig, hostApproved: boolean): Result {
    const redact = (value: string) => value
        .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
        .replace(/\b(AKIA[0-9A-Z]{16})\b/g, '[REDACTED_ACCESS_KEY]')
        .replace(/\b((?:api[_-]?key|password|secret|token|credential)\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[REDACTED]')
        .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]');
    const base = (outcome: Outcome, exit: number | null, durationMs: number, stdout: string, stderr: string, assertions: Result['assertions'] = []): Result => ({
        id: c.id, verificationType: c.verificationType ?? 'custom', outcome, passed: outcome === 'PASSED', exit, durationMs, stdout: redact(stdout).slice(0, 2000), stderr: redact(stderr).slice(0, 2000), logsCaptured: outcome !== 'SKIPPED', assertions
    });
    if (!hostApproved) return base('SKIPPED', null, 0, '', 'host execution requires the explicit --allow-host-execution flag');
    if (config.execution?.requiresIsolation) return base('SKIPPED', null, 0, '', 'required isolated execution is unavailable; refusing host execution');
    const [configuredBinary, ...args] = c.command;
    if (!config.execution?.allowedCommands?.includes(configuredBinary)) {
        return base('SKIPPED', null, 0, '', `command ${configuredBinary} is not in execution.allowedCommands`);
    }
    const binary = executableFor(configuredBinary);
    if (!binary) return base('INFRASTRUCTURE_ERROR', null, 0, '', `approved command is unavailable: ${configuredBinary}`);
    const env: Record<string, string> = {PATH: dirname(binary)};
    for (const name of config.execution.allowedEnv ?? []) {
        if (name === 'PATH' || deniedEnvironmentName.test(name)) continue;
        const value = process.env[name];
        if (value !== undefined) env[name] = value;
    }
    const timeoutMs = Math.min(c.timeoutMs ?? config.execution.maxTimeoutMs ?? 30_000, config.execution.maxTimeoutMs ?? hardTimeoutMs, hardTimeoutMs);
    const start = Date.now();
    const p = spawnSync(binary, args, {cwd, env, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true});
    const durationMs = Date.now() - start;
    if (p.error) {
        const timedOut = (p.error as NodeJS.ErrnoException).code === 'ETIMEDOUT' ||
            p.error.name === 'TimeoutError' || p.error.message.toLowerCase().includes('timed out');
        return base(timedOut ? 'TIMED_OUT' : 'INFRASTRUCTURE_ERROR', p.status, durationMs, p.stdout ?? '', p.stderr ?? p.error.message);
    }
    const assertions: Result['assertions'] = [];
    const expectedExit = c.expectedExit ?? 0;
    assertions.push({name: 'exitCode', passed: p.status === expectedExit, message: p.status === expectedExit ? `exit code ${expectedExit} matched` : `expected exit code ${expectedExit}, got ${p.status}`});
    if (c.expectedOutput !== undefined) {
        assertions.push({name: 'expectedOutput', passed: p.stdout === c.expectedOutput, message: p.stdout === c.expectedOutput ? 'output matched' : 'output did not match expected value'});
    }
    if (c.expectedOutputIncludes !== undefined) {
        assertions.push({name: 'expectedOutputIncludes', passed: (p.stdout ?? '').includes(c.expectedOutputIncludes), message: (p.stdout ?? '').includes(c.expectedOutputIncludes) ? 'output contained expected text' : 'output did not contain expected text'});
    }
    assertions.push(...assertFileAssertions(c.fileAssertions ?? [], cwd));
    assertions.push(...repositoryAssertions(c.repository, cwd));
    const passed = assertions.every(assertion => assertion.passed);
    return base(passed ? 'PASSED' : 'FAILED', p.status, durationMs, p.stdout ?? '', p.stderr ?? '', assertions);
}

function loadConfig(path: string): EvalConfig {
    const file = join(path, 'eval.json');
    if (!existsSync(file)) return {};
    const info = lstatSync(file);
    if (info.isSymbolicLink() || !info.isFile() || info.size > maxSkillFileBytes) {
        throw new Error(`eval.json must be a regular file no larger than ${maxSkillFileBytes} bytes`);
    }
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('eval.json must contain a JSON object');
    const config = raw as EvalConfig;
    if (config.cases !== undefined && (!Array.isArray(config.cases) || config.cases.length > maxEvaluationCases || config.cases.some((item: unknown) => {
        if (typeof item !== 'object' || item === null || Array.isArray(item)) return true;
        const c = item as Partial<Case>;
        return typeof c.id !== 'string' || !c.id || !Array.isArray(c.command) ||
            !c.command.length || c.command.some(part => typeof part !== 'string') ||
            (c.verificationType !== undefined && !['unit', 'integration', 'custom'].includes(c.verificationType)) ||
            (c.expectedExit !== undefined && !Number.isInteger(c.expectedExit)) ||
            (c.timeoutMs !== undefined && (!Number.isInteger(c.timeoutMs) || c.timeoutMs < 1 || c.timeoutMs > hardTimeoutMs)) ||
            (c.expectedOutput !== undefined && typeof c.expectedOutput !== 'string') ||
            (c.expectedOutputIncludes !== undefined && typeof c.expectedOutputIncludes !== 'string') ||
            (c.fileAssertions !== undefined && (!Array.isArray(c.fileAssertions) || c.fileAssertions.some(assertion =>
                typeof assertion.path !== 'string' || !assertion.path || assertion.path.includes('\0') ||
                (assertion.exists !== undefined && typeof assertion.exists !== 'boolean') ||
                (assertion.contains !== undefined && typeof assertion.contains !== 'string') ||
                (assertion.equals !== undefined && typeof assertion.equals !== 'string')
            ))) ||
            (c.repository !== undefined && (typeof c.repository !== 'object' || c.repository === null ||
                (c.repository.clean !== undefined && typeof c.repository.clean !== 'boolean') ||
                (c.repository.branch !== undefined && typeof c.repository.branch !== 'string')));
    }))) {
        throw new Error('eval.json contains invalid cases; each needs an id, a nonempty string command array, and valid optional expectedExit/timeoutMs');
    }
    if (config.benchmark !== undefined) {
        const benchmark = config.benchmark;
        if (typeof benchmark !== 'object' || benchmark === null || !Array.isArray(benchmark.tasks) ||
            benchmark.tasks.length > 100 || benchmark.tasks.some((item: unknown) => {
                if (typeof item !== 'object' || item === null || Array.isArray(item)) return true;
                const task = item as Partial<BenchmarkTask>;
                return typeof task.id !== 'string' || !task.id || typeof task.prompt !== 'string' || !task.prompt ||
                    (task.expectedOutputIncludes !== undefined && typeof task.expectedOutputIncludes !== 'string') ||
                    (task.expectedSkillActivation !== undefined && typeof task.expectedSkillActivation !== 'boolean') ||
                    (task.fileAssertions !== undefined && (!Array.isArray(task.fileAssertions) || task.fileAssertions.some(assertion =>
                        typeof assertion.path !== 'string' || !assertion.path || assertion.path.includes('\0') ||
                        (assertion.exists !== undefined && typeof assertion.exists !== 'boolean') ||
                        (assertion.contains !== undefined && typeof assertion.contains !== 'string') ||
                        (assertion.equals !== undefined && typeof assertion.equals !== 'string')
                    )));
            })) {
            throw new Error('eval.json benchmark requires up to 100 tasks with an id, prompt, and valid optional output/file assertions');
        }
    }
    if (config.baselineDir !== undefined && typeof config.baselineDir !== 'string') throw new Error('eval.json baselineDir must be a string');
    if (config.skillDir !== undefined && typeof config.skillDir !== 'string') throw new Error('eval.json skillDir must be a string');
    if (config.execution !== undefined) {
        const execution = config.execution as EvalConfig['execution'];
        if (typeof execution !== 'object' || execution === null ||
            (execution.allowedCommands !== undefined && (!Array.isArray(execution.allowedCommands) || execution.allowedCommands.some(value => typeof value !== 'string' || !value))) ||
            (execution.allowedEnv !== undefined && (!Array.isArray(execution.allowedEnv) || execution.allowedEnv.some(value => typeof value !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)))) ||
            (execution.maxTimeoutMs !== undefined && (!Number.isInteger(execution.maxTimeoutMs) || execution.maxTimeoutMs < 1 || execution.maxTimeoutMs > hardTimeoutMs)) ||
            (execution.requiresIsolation !== undefined && typeof execution.requiresIsolation !== 'boolean')) {
            throw new Error('eval.json execution must use valid command/environment allowlists, timeout <= 60000ms, and boolean requiresIsolation');
        }
    }
    return config;
}

function runCases(cases: Case[], cwd: string, runs: number, config: EvalConfig, hostApproved: boolean): Result[][] {
    return Array.from({length: runs}, () => cases.map(c => execute(c, cwd, config, hostApproved)));
}

function passRate(runs: Result[][]): number {
    const all = runs.flat();
    return taskPassRate(all.map(result => result.outcome)) ?? 0;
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
    const findings = targets.flatMap(target => target.findings.map(finding => ({
        ...finding,
        file: join(target.target, finding.file)
    })));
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

function configuredDirectory(root: string, value: string): string | null {
    if (value.includes('\0')) return null;
    const target = resolve(root, value);
    try {
        assertContained(root, target);
        const rootReal = realpathSync(root);
        const targetRelative = relative(resolve(root), target);
        let current = rootReal;
        for (const part of targetRelative.split(sep).filter(Boolean)) {
            current = join(current, part);
            if (lstatSync(current).isSymbolicLink()) return null;
        }
        return directoryExists(target) ? target : null;
    } catch {
        return null;
    }
}

function functional(path: string, config: EvalConfig, runs: number, hostApproved: boolean): Check {
    if (!config.cases?.length) return {status: 'NOT_CONFIGURED', message: 'eval.json with nonempty cases is required'};
    const skillDir = configuredDirectory(path, config.skillDir ?? '.');
    if (!skillDir) return {status: 'NOT_CONFIGURED', message: 'configured skillDir is unavailable or escapes the skill root'};
    const results = runCases(config.cases, skillDir, runs, config, hostApproved);
    const outcomes = results.flat().map(result => result.outcome);
    const status = evaluationStatus(outcomes, summarizeEvidence({
        logs: results.flat().every(result => Boolean(result.stdout || result.stderr)),
        assertions: results.flat().every(result => result.assertions.length > 0),
        traces: false,
        verificationResults: results.length > 0,
        executionMetadata: true
    }, ['executionMetadata']));
    const passed = outcomes.every(outcome => outcome === 'PASSED');
    const skipped = outcomes.every(outcome => outcome === 'SKIPPED');
    const failures = outcomes.filter(outcome => outcome === 'INFRASTRUCTURE_ERROR' || outcome === 'TIMED_OUT');
    return {
        status: passed ? 'PASSED' : status === 'FAILED' ? 'FAILED' : skipped ? 'SKIPPED' : 'NOT_CONFIGURED',
        message: passed ? 'all configured test cases passed' : skipped ? 'execution skipped until explicitly approved and configured' :
            failures.length ? `${failures.length} execution infrastructure failure(s) or timeout(s)` : 'configured functional checks are incomplete',
        runs: results,
        passRate: taskPassRate(outcomes),
        outcomes
    };
}

function benchmark(path: string, flags: string[]): number {
    validateSkillRoot(path);
    const config = loadConfig(path);
    const tasks = config.benchmark?.tasks;
    const selectedAgent = option(flags, '--agent');
    if (!tasks?.length) {
        console.log(JSON.stringify({kind: 'benchmark', status: 'INCOMPLETE', message: 'eval.json must configure benchmark.tasks with objective assertions'}));
        return 3;
    }
    if (selectedAgent !== 'codex' && selectedAgent !== 'claude') {
        throw new Error('benchmark requires --agent codex or --agent claude');
    }
    const agentId: AgentId = selectedAgent;
    const projectPath = option(flags, '--project');
    if (!projectPath) throw new Error('benchmark requires --project <directory> for the clean project template');
    const projectTemplate = resolve(projectPath);
    if (!existsSync(projectTemplate) || lstatSync(projectTemplate).isSymbolicLink() || !statSync(projectTemplate).isDirectory()) {
        throw new Error(`project template must be an existing non-symlink directory: ${projectTemplate}`);
    }
    const projectRealPath = realpathSync(projectTemplate);
    const skillRealPath = realpathSync(path);
    if (projectRealPath === skillRealPath ||
        projectRealPath.startsWith(skillRealPath + sep) ||
        skillRealPath.startsWith(projectRealPath + sep)) {
        throw new Error('project template and target skill must be separate trees so the baseline cannot inherit the skill or grading configuration');
    }
    const targetValidation = validateSkill(path);
    if (targetValidation.status !== 'PASSED') {
        console.log(JSON.stringify({kind: 'agent-benchmark', status: 'FAILED', message: targetValidation.message}));
        return 1;
    }
    const targetSecurityFindings = scanSkillTree(path);
    const referencePathOption = option(flags, '--reference-skill');
    let referenceSkillPath: string | null = null;
    let referenceSecurityFindings: Finding[] = [];
    if (referencePathOption) {
        referenceSkillPath = resolve(referencePathOption);
        if (!existsSync(referenceSkillPath) || !statSync(referenceSkillPath).isDirectory()) {
            throw new Error('--reference-skill must be a skill directory');
        }
        const referenceValidation = validateSkill(referenceSkillPath);
        if (referenceValidation.status !== 'PASSED') {
            console.log(JSON.stringify({kind: 'agent-benchmark', status: 'FAILED', message: `reference skill: ${referenceValidation.message}`}));
            return 1;
        }
        const referenceRealPath = realpathSync(referenceSkillPath);
        if (referenceRealPath === projectRealPath || referenceRealPath.startsWith(projectRealPath + sep) ||
            projectRealPath.startsWith(referenceRealPath + sep) || referenceRealPath === skillRealPath ||
            referenceRealPath.startsWith(skillRealPath + sep) || skillRealPath.startsWith(referenceRealPath + sep)) {
            throw new Error('project template and reference/target skills must be separate trees');
        }
        referenceSecurityFindings = scanSkillTree(referenceSkillPath);
    }
    const blockingFindings = (findings: Finding[]) =>
        findings.filter(finding => finding.severity === 'CRITICAL' || finding.severity === 'HIGH');
    const blockedTargetFindings = blockingFindings(targetSecurityFindings);
    const blockedReferenceFindings = blockingFindings(referenceSecurityFindings);
    if (blockedTargetFindings.length || blockedReferenceFindings.length) {
        const output = {
            kind: 'agent-benchmark',
            schemaVersion: 1,
            status: 'FAILED',
            complete: true,
            message: 'refusing agent execution because the target or reference skill has blocking static security findings',
            securityGate: {
                referenceFindings: referenceSkillPath ? referenceSecurityFindings : null,
                targetFindings: targetSecurityFindings,
                passed: false
            }
        };
        writeReportFile(reportFile(path, flags, 'benchmark.json'), JSON.stringify(output, null, 2));
        console.log(JSON.stringify(output, null, 2));
        return 1;
    }
    const runCount = getRuns(flags);
    if (runCount > 20) throw new Error('--runs for benchmark must be between 1 and 20');
    if (tasks.length * runCount > 100) throw new Error('benchmark is limited to 100 task/run pairs; reduce --runs or the configured task count');
    const approved = flags.includes('--allow-agent-execution');
    const observations: Record<'baseline' | 'treatment', Array<BenchmarkRun & {assertions: Array<{name: string; passed: boolean}>; agentStatus: string}>> = {
        baseline: [],
        treatment: []
    };
    const errors: string[] = [];

    const runSide = (side: 'baseline' | 'treatment', task: BenchmarkTask, cwd: string, home: string, runIndex: number) => {
        const execution = executeAgent(agentAdapters[agentId], {
            prompt: task.prompt,
            cwd,
            home,
            timeoutMs: 60_000
        }, {approved});
        const agent = execution.observation;
        const assertions: Array<{name: string; passed: boolean}> = [];
        let outcome: Outcome;
        if (agent.status === 'TIMED_OUT') outcome = 'TIMED_OUT';
        else if (agent.status === 'INFRASTRUCTURE_ERROR' || agent.status === 'AUTHENTICATION_FAILED') outcome = 'INFRASTRUCTURE_ERROR';
        else if (agent.status === 'NOT_CONFIGURED' || agent.status === 'UNSUPPORTED') outcome = 'SKIPPED';
        else if (agent.status === 'SKIPPED') outcome = 'SKIPPED';
        else if (agent.status === 'FAILED') outcome = 'FAILED';
        else if (task.expectedOutputIncludes === undefined && !task.fileAssertions?.length) outcome = 'INCOMPLETE';
        else {
            if (task.expectedOutputIncludes !== undefined) {
                assertions.push({
                    name: 'expectedOutputIncludes',
                    passed: agent.response.includes(task.expectedOutputIncludes)
                });
            }
            if (task.fileAssertions?.length) {
                assertions.push(...assertFileAssertions(task.fileAssertions, cwd).map(assertion => ({
                    name: assertion.name,
                    passed: assertion.passed
                })));
            }
            outcome = assertions.every(assertion => assertion.passed) ? 'PASSED' : 'FAILED';
        }
        const executionRecord: BenchmarkRun & {assertions: Array<{name: string; passed: boolean}>; agentStatus: string} = {
            taskId: task.id,
            outcome,
            durationMs: agent.durationMs,
            toolCalls: agent.toolCalls,
            inputTokens: agent.inputTokens,
            outputTokens: agent.outputTokens,
            costUsd: agent.costUsd,
            securityViolations: side === 'baseline' && !referenceSkillPath
                ? undefined
                : (side === 'baseline' ? referenceSecurityFindings : targetSecurityFindings)
                    .filter(finding => finding.severity === 'CRITICAL' || finding.severity === 'HIGH').length,
            expectedSkillActivation: task.expectedSkillActivation ?? null,
            observedSkillLoaded: agent.skillLoaded,
            assertions,
            agentStatus: agent.status
        };
        observations[side].push(executionRecord);
        if (agent.status !== 'PASSED') errors.push(`${side} ${task.id} run ${runIndex + 1}: ${agent.status}`);
    };

    for (let runIndex = 0; runIndex < runCount; runIndex++) {
        for (let taskIndex = 0; taskIndex < tasks.length; taskIndex++) {
            const task = tasks[taskIndex];
            let pair: ReturnType<typeof createPairedWorkspaces>;
            try {
                pair = createPairedWorkspaces(projectTemplate, path, agentId, referenceSkillPath ?? undefined);
            } catch (error) {
                console.log(JSON.stringify({kind: 'benchmark', status: 'INCOMPLETE', message: error instanceof Error ? error.message : String(error)}));
                return 3;
            }
            try {
                const homes = {
                    baseline: join(pair.root, 'baseline-home'),
                    treatment: join(pair.root, 'treatment-home')
                };
                mkdirSync(homes.baseline);
                mkdirSync(homes.treatment);
                const order: Array<'baseline' | 'treatment'> =
                    (runIndex + taskIndex) % 2 === 0 ? ['baseline', 'treatment'] : ['treatment', 'baseline'];
                for (const side of order) {
                    runSide(side, task, pair[side], homes[side], runIndex);
                }
            } finally {
                pair.cleanup();
            }
        }
    }

    const metrics = compareBenchmarkRuns(observations.baseline, observations.treatment);
    const referenceMetrics = referenceSkillPath
        ? compareBenchmarkRuns(observations.baseline, observations.baseline) : null;
    const regressionAnalysis = referenceMetrics ? detectBenchmarkRegressions(metrics, referenceMetrics) : null;
    const resultOutcomes = [...observations.baseline, ...observations.treatment].map(result => result.outcome);
    const incomplete = resultOutcomes.some(outcome => outcome === 'INCOMPLETE' || outcome === 'TIMED_OUT' ||
        outcome === 'INFRASTRUCTURE_ERROR' || outcome === 'SKIPPED');
    const failed = resultOutcomes.includes('FAILED') || targetSecurityFindings.some(finding => finding.severity === 'CRITICAL' || finding.severity === 'HIGH');
    const status = failed ? 'FAILED' : incomplete ? 'INCOMPLETE' : 'PASSED';
    const benchmarkEvidence = {
        collected: {
            logs: false,
            assertions: [...observations.baseline, ...observations.treatment].every(result => result.assertions.length > 0),
            traces: false,
            verificationResults: [...observations.baseline, ...observations.treatment].every(result => result.assertions.length > 0),
            executionMetadata: true
        },
        required: ['assertions', 'verificationResults', 'executionMetadata'],
        missing: [...observations.baseline, ...observations.treatment].some(result => result.assertions.length === 0)
            ? ['assertions', 'verificationResults'] : [],
        complete: [...observations.baseline, ...observations.treatment].every(result => result.assertions.length > 0)
    };
    const publicRuns = (runs: typeof observations.baseline) => runs.map(({expectedSkillActivation: _label, ...result}) => result);
    const manifest = {
        schemaVersion: 1,
        evaluationId: randomUUID(),
        timestamp: new Date().toISOString(),
        skill: {path: relative(process.cwd(), path), version: skillVersion(path), commitSHA: gitRevision(path)},
        evaluator: {name: 'agent-skill-evaluator', version: evaluatorVersion},
        agent: {id: agentId, modelId: null, runtimeVersion: null},
        referenceSkill: referenceSkillPath ? {
            path: relative(process.cwd(), referenceSkillPath),
            version: skillVersion(referenceSkillPath),
            commitSHA: gitRevision(referenceSkillPath)
        } : null,
        taskDatasetHash: `sha256:${createHash('sha256').update(JSON.stringify(tasks)).digest('hex')}`,
        configuration: {
            taskCount: tasks.length,
            taskIds: tasks.map(task => task.id),
            assertionsPerTask: tasks.map(task => ({
                id: task.id,
                outputAssertionConfigured: task.expectedOutputIncludes !== undefined,
                fileAssertionCount: task.fileAssertions?.length ?? 0
            }))
        },
        environment: {
            operatingSystem: process.platform,
            architecture: process.arch,
            nodeVersion: process.versions.node,
            sandboxModeRequested: agentAdapters[agentId].isolation
        },
        toolPermissions: ['Codex workspace-write mode requested when runtime capability is present; not independently verified'],
        executionLimits: {runCount, taskCount: tasks.length, maxTaskPairs: 100, timeoutMs: 60_000},
        evidence: benchmarkEvidence,
        reproducibility: {
            deterministicEvaluationLogic: true,
            agentRunDeterminismGuaranteed: false,
            note: 'Paired runs use clean working directories and alternating order; agent behavior is nondeterministic.'
        }
    };
    const output = {
        kind: 'agent-benchmark',
        schemaVersion: 1,
        status,
        complete: status !== 'INCOMPLETE',
        agent: {id: agentId, sandboxModeRequested: agentAdapters[agentId].isolation, runtimeVersion: null},
        project: {sourceCleanedAfterEachPair: true},
        runCount,
        taskCount: tasks.length,
        baseline: publicRuns(observations.baseline),
        treatment: publicRuns(observations.treatment),
        metrics,
        regressionAnalysis,
        securityGate: {
            referenceFindings: referenceSkillPath ? referenceSecurityFindings : null,
            targetFindings: targetSecurityFindings,
            passed: targetSecurityFindings.length === 0
        },
        errors,
        manifest,
        limitations: [
            'Skill-loaded state and instruction adherence are not inferred from task outcomes.',
            'Confidence intervals are omitted for samples smaller than five.',
            'Only configured output and file assertions count as objective task verification.',
            'A clean temporary working directory is not itself a host security sandbox.'
        ]
    };
    writeReportFile(reportFile(path, flags, 'benchmark.json'), JSON.stringify(output, null, 2));
    console.log(JSON.stringify(output, null, 2));
    return status === 'FAILED' ? 1 : status === 'INCOMPLETE' ? 3 : 0;
}

function baseline(path: string, config: EvalConfig, runs: number, hostApproved: boolean): Check {
    if (!config.baselineDir || !config.cases?.length) return {status: 'NOT_CONFIGURED', message: 'eval.json must configure baselineDir and nonempty cases'};
    const baselineDir = configuredDirectory(path, config.baselineDir);
    const skillDir = configuredDirectory(path, config.skillDir ?? '.');
    if (!baselineDir) return {status: 'NOT_CONFIGURED', message: 'configured baselineDir is unavailable or escapes the skill root'};
    if (!skillDir) return {status: 'NOT_CONFIGURED', message: 'configured skillDir is unavailable or escapes the skill root'};
    if (config.execution?.requiresIsolation) return {status: 'SKIPPED', message: 'required isolated execution is unavailable; refusing host execution'};
    const baselineRuns = runCases(config.cases, baselineDir, runs, config, hostApproved);
    const skillRuns = runCases(config.cases, skillDir, runs, config, hostApproved);
    const baselineOutcomes = baselineRuns.flat().map(result => result.outcome);
    const skillOutcomes = skillRuns.flat().map(result => result.outcome);
    const allOutcomes = [...baselineOutcomes, ...skillOutcomes];
    const infrastructureErrors = allOutcomes.filter(outcome => outcome === 'INFRASTRUCTURE_ERROR' || outcome === 'TIMED_OUT');
    const skipped = allOutcomes.some(outcome => outcome === 'SKIPPED');
    const baselinePassRate = taskPassRate(baselineOutcomes);
    const skillPassRate = taskPassRate(skillOutcomes);
    const skillPassed = skillOutcomes.length > 0 && skillOutcomes.every(outcome => outcome === 'PASSED');
    const skillFailed = skillOutcomes.includes('FAILED');
    const passed = skillPassed && !infrastructureErrors.length && !skipped &&
        baselinePassRate !== null && skillPassRate !== null && skillPassRate >= baselinePassRate;
    return {
        status: passed ? 'PASSED' : skillFailed ? 'FAILED' : infrastructureErrors.length ? 'NOT_CONFIGURED' : skipped ? 'SKIPPED' : 'FAILED',
        message: passed ? 'skill passed all cases and did not regress against the baseline' : skillFailed ? 'one or more skill test cases failed' :
            infrastructureErrors.length ? `${infrastructureErrors.length} infrastructure failure(s) or timeout(s)` :
                skipped ? 'execution skipped until explicitly approved and configured' : 'one or more baseline or skill test cases failed',
        baselinePassed: baselineOutcomes.length > 0 && baselineOutcomes.every(outcome => outcome === 'PASSED'),
        skillPassed,
        baselinePassRate,
        skillPassRate,
        liftPercentagePoints: baselinePassRate === null || skillPassRate === null ? null : 100 * (skillPassRate - baselinePassRate),
        baseline: baselineRuns,
        skill: skillRuns,
        infrastructureFailures: infrastructureErrors.length
    };
}

function gitRevision(path: string): string | null {
    const git = executableFor('git');
    if (!git) return null;
    const result = spawnSync(git, ['rev-parse', 'HEAD'], {
        cwd: path,
        encoding: 'utf8',
        timeout: 5000,
        env: {PATH: dirname(git), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0'}
    });
    return !result.error && result.status === 0 ? result.stdout.trim() : null;
}

function skillVersion(path: string): string | null {
    const file = join(path, 'SKILL.md');
    if (!existsSync(file)) return null;
    const content = readSkillFile(file);
    return content.match(/^version:\s*(.+)$/m)?.[1]?.trim() ?? null;
}

function createManifest(path: string, config: EvalConfig, runs: number, checks: Record<string, Check>) {
    const datasetHash = createHash('sha256').update(JSON.stringify(config.cases ?? [])).digest('hex');
    const allResults = Object.values(checks).flatMap(check => {
        const result = check.runs;
        return Array.isArray(result) ? result.flat() as Result[] : [];
    });
    const infrastructureFailures = allResults.filter(result => result.outcome === 'INFRASTRUCTURE_ERROR' || result.outcome === 'TIMED_OUT');
    const functionalRequested = checks.functional !== undefined || checks.baseline !== undefined;
    const evidence: Evidence = {
        logs: allResults.every(result => result.logsCaptured) && allResults.length > 0,
        assertions: allResults.every(result => result.assertions.length > 0) && allResults.length > 0,
        traces: false,
        verificationResults: allResults.every(result => result.assertions.length > 0) && allResults.length > 0,
        executionMetadata: true
    };
    const evidenceSummary = summarizeEvidence(
        evidence,
        functionalRequested ? ['logs', 'assertions', 'verificationResults', 'executionMetadata'] : ['executionMetadata']
    );
    const environment = {
        operatingSystem: process.platform,
        architecture: process.arch,
        nodeVersion: process.versions.node,
        executionMode: config.execution?.requiresIsolation ? 'isolation-required-unavailable' : 'host-opt-in',
        isolated: false
    };
    return {
        schemaVersion: manifestSchemaVersion,
        evaluationId: randomUUID(),
        timestamp: new Date().toISOString(),
        skill: {path: relative(process.cwd(), path), version: skillVersion(path), commitSHA: gitRevision(path)},
        evaluator: {name: 'agent-skill-evaluator', version: evaluatorVersion},
        agent: {configured: false, agentId: null, modelId: null, runtimeVersion: null},
        taskDatasetHash: `sha256:${datasetHash}`,
        configuration: {
            skillDir: config.skillDir ?? '.',
            baselineDir: config.baselineDir ?? null,
            execution: {
                allowedCommands: config.execution?.allowedCommands ?? [],
                allowedEnv: config.execution?.allowedEnv ?? [],
                maxTimeoutMs: config.execution?.maxTimeoutMs ?? hardTimeoutMs,
                requiresIsolation: config.execution?.requiresIsolation ?? false
            },
            cases: (config.cases ?? []).map(item => ({
                id: item.id,
                verificationType: item.verificationType ?? 'custom',
                command: item.command[0],
                expectedExit: item.expectedExit ?? 0,
                expectedOutputConfigured: item.expectedOutput !== undefined,
                expectedOutputIncludesConfigured: item.expectedOutputIncludes !== undefined,
                fileAssertionCount: item.fileAssertions?.length ?? 0,
                repositoryAssertionConfigured: item.repository !== undefined
            }))
        },
        environment,
        toolPermissions: config.execution?.allowedCommands ?? [],
        executionLimits: {
            runCount: runs,
            maxTimeoutMs: config.execution?.maxTimeoutMs ?? hardTimeoutMs,
            maxSkillFileBytes
        },
        testResults: allResults,
        infrastructureFailures,
        evidence: {collected: evidence, ...evidenceSummary},
        reproducibility: {
            deterministicEvaluationLogic: true,
            agentRunDeterminismGuaranteed: false,
            note: 'Agent runtimes are not integrated; host command runs may depend on the machine environment.'
        }
    };
}

function evaluate(path: string, flags: string[]): number {
    const selected = option(flags, '--checks') ?? 'all';
    const runs = getRuns(flags);
    const hostApproved = flags.includes('--allow-host-execution');
    validateSkillRoot(path);
    const config = loadConfig(path);
    const checks: Record<string, Check> = {};
    const requested = (name: string) => selected === 'all' || selected === name;
    const skillFile = join(path, 'SKILL.md');
    if (requested('structure')) checks.structure = validateSkill(path);
    if (requested('security')) {
        if (!existsSync(skillFile)) checks.security = {status: 'FAILED', message: 'missing SKILL.md'};
        else {
            const findings = scanFiles(path, skillFile);
            checks.security = {status: findings.length ? 'FAILED' : 'PASSED', message: `${findings.length} security finding(s)`, findings};
        }
    }
    if (requested('functional')) checks.functional = functional(path, config, runs, hostApproved);
    if (requested('baseline')) checks.baseline = baseline(path, config, runs, hostApproved);
    if (selected === 'all' && config.benchmark?.tasks?.length) {
        checks.agentBenchmark = {
            status: 'NOT_CONFIGURED',
            message: 'benchmark tasks are configured; run `skill-eval benchmark` with an explicit agent, project directory, and --allow-agent-execution'
        };
    }
    if (selected === 'quality') {
        checks.quality = {status: 'NOT_CONFIGURED', message: 'quality scoring requires at least one completed evaluation check; select a check or run the full evaluation'};
    } else if (selected === 'all') {
        const completed = Object.values(checks).filter(check => check.status === 'PASSED' || check.status === 'FAILED');
        const passed = completed.filter(check => check.status === 'PASSED').length;
        checks.quality = completed.length
            ? {status: 'PASSED', message: 'quality score derived from completed static and configured checks', score: Math.round(100 * passed / completed.length)}
            : {status: 'NOT_CONFIGURED', message: 'quality scoring requires at least one completed evaluation check'};
    }
    const statuses = Object.values(checks).map(check => check.status);
    const failed = statuses.includes('FAILED');
    const incomplete = statuses.includes('NOT_CONFIGURED') || statuses.includes('SKIPPED');
    const manifest = createManifest(path, config, runs, checks);
    const evidenceIncomplete = !manifest.evidence.complete;
    const output = {
        kind: 'evaluation',
        schemaVersion: manifestSchemaVersion,
        skill: relative(process.cwd(), path),
        checks,
        manifest,
        complete: !incomplete && !evidenceIncomplete,
        status: failed ? 'FAILED' : incomplete || evidenceIncomplete ? 'INCOMPLETE' : 'PASSED'
    };
    const outputPath = reportFile(path, flags);
    writeReportFile(outputPath, JSON.stringify(output, null, 2));
    writeReportFile(option(flags, '--output') ? `${outputPath}.manifest.json` : join(dirname(outputPath), 'manifest.json'), JSON.stringify(manifest, null, 2));
    console.log(JSON.stringify(output, null, 2));
    return failed ? 1 : incomplete || evidenceIncomplete ? 3 : 0;
}

function compare(path: string, flags: string[]): number {
    if (flags.includes('--reference-skill')) return benchmark(path, flags);
    validateSkillRoot(path);
    const config = loadConfig(path);
    const result = baseline(path, config, getRuns(flags), flags.includes('--allow-host-execution'));
    const output = {kind: 'comparison', comparison: result};
    writeReportFile(reportFile(path, flags), JSON.stringify(output, null, 2));
    if (result.status === 'NOT_CONFIGURED' || result.status === 'SKIPPED') {
        console.log(JSON.stringify(output, null, 2));
        return 3;
    }
    console.log(JSON.stringify(output, null, 2));
    return result.status === 'FAILED' ? 1 : 0;
}

function report(path: string): number {
    validateSkillRoot(path);
    const reportDir = defaultReportDirectory(path);
    const legacyReportDir = join(path, 'reports');
    if (existsSync(legacyReportDir)) {
        assertContained(path, legacyReportDir);
        const info = lstatSync(legacyReportDir);
        if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`refusing unsafe reports directory: ${legacyReportDir}`);
    }
    const benchmarkResult = safeReportFile(reportDir, 'benchmark.json');
    const evaluationResult = safeReportFile(reportDir, 'result.json');
    const legacyBenchmarkResult = safeReportFile(legacyReportDir, 'benchmark.json');
    const legacyEvaluationResult = safeReportFile(legacyReportDir, 'result.json');
    const resultPath = [benchmarkResult, evaluationResult]
        .filter(candidate => existsSync(candidate))
        .sort((left, right) => statSync(right).mtimeMs - statSync(left).mtimeMs)[0] ??
        [legacyBenchmarkResult, legacyEvaluationResult]
            .filter(candidate => existsSync(candidate))
            .sort((left, right) => statSync(right).mtimeMs - statSync(left).mtimeMs)[0];
    if (!resultPath) throw new Error('evaluation or benchmark result is missing');
    if (lstatSync(resultPath).size > 20 * 1024 * 1024) throw new Error('evaluation result exceeds the report size limit');
    const source = JSON.parse(readFileSync(resultPath, 'utf8')) as unknown;
    mkdirSync(reportDir, {recursive: true});
    const output = safeReportFile(reportDir, 'report.html');
    writeFileSync(output, asHtml(basename(resultPath) === 'benchmark.json' ? 'Agent Benchmark' : 'Skill Evaluation', JSON.stringify(source, null, 2)));
    console.log(output);
    return 0;
}

export function runEngine(argv: string[]): number {
    const [cmd, ...args] = argv;
    if (!cmd || !args[0]) throw new Error('missing command or skill path');
    switch (cmd) {
        case 'security-scan': return security(args);
        case 'validate': {
            const result = validateSkill(resolve(args[0]));
            console.log(JSON.stringify(result, null, 2));
            return result.status === 'PASSED' ? 0 : 1;
        }
        case 'evaluate': return evaluate(resolve(args[0]), args.slice(1));
        case 'benchmark': return benchmark(resolve(args[0]), args.slice(1));
        case 'compare': return compare(resolve(args[0]), args.slice(1));
        case 'report': return report(resolve(args[0]));
        default: throw new Error(`unknown engine command: ${cmd}`);
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    try {
        process.exitCode = runEngine(process.argv.slice(2));
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 2;
    }
}
