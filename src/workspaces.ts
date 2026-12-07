import {cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync} from 'node:fs';
import {basename, join, relative, resolve, sep} from 'node:path';
import {tmpdir} from 'node:os';
import type {AgentId} from './agents.js';

const maxWorkspaceFileBytes = 10 * 1024 * 1024;
const maxWorkspaceBytes = 100 * 1024 * 1024;
const maxWorkspaceEntries = 20_000;
const maxWorkspaceDepth = 64;
const excludedNames = new Set([
    '.git', '.ssh', '.aws', '.config', '.npmrc', '.netrc', '.authinfo', '.pypirc',
    'node_modules', 'reports', 'eval.json', 'evaluation.json', 'expected-findings.json',
    'credentials.json', 'secrets.json', 'auth.json', 'id_rsa', 'id_ed25519'
]);

function excluded(name: string): boolean {
    return excludedNames.has(name) || name.startsWith('.env') ||
        /^(?:credentials|secrets)\./i.test(name) ||
        /\.(?:pem|key|p12|pfx|gpg|keystore|token|secret)$/i.test(name) ||
        /^(?:expected|hidden|private|grading|score|benchmark|eval(?:uation)?[-_.])/i.test(name);
}

export type PairedWorkspaces = {
    root: string;
    baseline: string;
    treatment: string;
    cleanup(): void;
};

function assertWithin(root: string, target: string): void {
    const rootReal = realpathSync(root);
    const targetReal = realpathSync(target);
    const path = relative(rootReal, targetReal);
    if (path === '..' || path.startsWith(`..${sep}`) || resolve(rootReal, path) !== targetReal) {
        throw new Error(`workspace path escapes source root: ${target}`);
    }
}

function copyTree(source: string, destination: string, total: {bytes: number; entries: number}, depth = 0): void {
    if (depth > maxWorkspaceDepth) throw new Error(`workspace exceeds ${maxWorkspaceDepth} directory levels`);
    const info = lstatSync(source);
    if (info.isSymbolicLink()) throw new Error(`refusing symbolic link in workspace source: ${source}`);
    if (info.isDirectory()) {
        mkdirSync(destination, {recursive: true});
        const entries = readdirSync(source, {withFileTypes: true});
        total.entries += entries.length;
        if (total.entries > maxWorkspaceEntries) throw new Error(`workspace exceeds ${maxWorkspaceEntries} entries`);
        for (const entry of entries) {
            if (excluded(entry.name)) continue;
            const from = join(source, entry.name);
            const to = join(destination, entry.name);
            if (entry.isSymbolicLink()) throw new Error(`refusing symbolic link in workspace source: ${from}`);
            if (!entry.isDirectory() && !entry.isFile()) throw new Error(`refusing special workspace entry: ${from}`);
            copyTree(from, to, total, depth + 1);
        }
        return;
    }
    if (!info.isFile() || info.size > maxWorkspaceFileBytes) throw new Error(`workspace file exceeds type or ${maxWorkspaceFileBytes} byte limit: ${source}`);
    total.bytes += info.size;
    if (total.bytes > maxWorkspaceBytes) throw new Error(`workspace exceeds ${maxWorkspaceBytes} byte copy limit`);
    cpSync(source, destination);
}

function skillFile(root: string): string {
    const candidate = lstatSync(root);
    if (candidate.isSymbolicLink()) throw new Error(`refusing symbolic-link skill source: ${root}`);
    const file = candidate.isDirectory() ? join(root, 'SKILL.md') : root;
    const info = lstatSync(file);
    if (info.isSymbolicLink() || !info.isFile() || info.size > maxWorkspaceFileBytes) {
        throw new Error(`skill source must contain a bounded regular SKILL.md: ${file}`);
    }
    assertWithin(candidate.isDirectory() ? root : resolve(root, '..'), file);
    return file;
}

function installSkill(skillPath: string, destination: string): void {
    const sourceFile = skillFile(skillPath);
    const skillRoot = sourceFile === skillPath ? resolve(skillPath, '..') : skillPath;
    mkdirSync(destination, {recursive: true});
    copyTree(skillRoot, destination, {bytes: 0, entries: 0});
}

export function createPairedWorkspaces(
    projectTemplate: string,
    sourceSkill: string,
    agent: AgentId,
    referenceSkill?: string
): PairedWorkspaces {
    if (!existsSync(projectTemplate) || lstatSync(projectTemplate).isSymbolicLink() || !statSync(projectTemplate).isDirectory()) {
        throw new Error(`project template must be an existing non-symlink directory: ${projectTemplate}`);
    }
    const root = mkdtempSync(join(tmpdir(), 'skill-eval-pair-'));
    const baseline = join(root, 'baseline');
    const treatment = join(root, 'treatment');
    try {
        copyTree(projectTemplate, baseline, {bytes: 0, entries: 0});
        copyTree(projectTemplate, treatment, {bytes: 0, entries: 0});
        const platformDir = agent === 'codex' ? '.agents/skills' : '.claude/skills';
        if (referenceSkill) {
            const refFile = skillFile(referenceSkill);
            const refRoot = refFile === referenceSkill ? resolve(referenceSkill, '..') : referenceSkill;
            installSkill(referenceSkill, join(baseline, platformDir, basename(refRoot)));
        }
        const sourceFile = skillFile(sourceSkill);
        const sourceRoot = sourceFile === sourceSkill ? resolve(sourceSkill, '..') : sourceSkill;
        installSkill(sourceSkill, join(treatment, platformDir, basename(sourceRoot)));
        return {
            root,
            baseline,
            treatment,
            cleanup: () => rmSync(root, {recursive: true, force: true})
        };
    } catch (error) {
        rmSync(root, {recursive: true, force: true});
        throw error;
    }
}
