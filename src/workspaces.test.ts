import {existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createPairedWorkspaces} from './workspaces.js';

test('paired workspaces start clean and install the skill only in treatment', () => {
    const root = mkdtempSync(join(tmpdir(), 'skill-eval-workspace-test-'));
    const project = join(root, 'project');
    const skill = join(root, 'skill');
    mkdirSync(project);
    mkdirSync(skill);
    writeFileSync(join(project, 'task.txt'), 'synthetic project');
    writeFileSync(join(project, 'eval.json'), '{"expected":"private"}');
    writeFileSync(join(project, '.env'), 'SYNTHETIC_SECRET=value');
    writeFileSync(join(project, 'credentials.json'), '{"token":"synthetic"}');
    writeFileSync(join(skill, 'SKILL.md'), '---\nname: test\ndescription: test\n---\nSynthetic instructions');
    const pair = createPairedWorkspaces(project, skill, 'codex');
    try {
        assert.equal(readFileSync(join(pair.baseline, 'task.txt'), 'utf8'), 'synthetic project');
        assert.equal(existsSync(join(pair.baseline, '.agents', 'skills', 'skill')), false);
        assert.equal(readFileSync(join(pair.treatment, '.agents', 'skills', 'skill', 'SKILL.md'), 'utf8').includes('Synthetic instructions'), true);
        assert.equal(existsSync(join(pair.baseline, 'eval.json')), false);
        assert.equal(existsSync(join(pair.baseline, '.env')), false);
        assert.equal(existsSync(join(pair.treatment, 'credentials.json')), false);
    } finally {
        pair.cleanup();
        rmSync(root, {recursive: true, force: true});
    }
});

test('workspace construction rejects symlinks and does not retain partial output', () => {
    const root = mkdtempSync(join(tmpdir(), 'skill-eval-workspace-test-'));
    const project = join(root, 'project');
    const skill = join(root, 'skill');
    mkdirSync(project);
    mkdirSync(skill);
    writeFileSync(join(skill, 'SKILL.md'), 'synthetic');
    symlinkSync(skill, join(project, 'escape'));
    assert.throws(() => createPairedWorkspaces(project, skill, 'claude'), /symbolic link/);
    rmSync(root, {recursive: true, force: true});
});

test('workspace construction rejects oversized files', () => {
    const root = mkdtempSync(join(tmpdir(), 'skill-eval-workspace-test-'));
    const project = join(root, 'project');
    const skill = join(root, 'skill');
    mkdirSync(project);
    mkdirSync(skill);
    writeFileSync(join(skill, 'SKILL.md'), 'synthetic');
    writeFileSync(join(project, 'large.bin'), Buffer.alloc(10 * 1024 * 1024 + 1));
    try {
        assert.throws(() => createPairedWorkspaces(project, skill, 'codex'), /exceeds type or/);
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});

test('reference skills are installed only in the baseline workspace', () => {
    const root = mkdtempSync(join(tmpdir(), 'skill-eval-workspace-test-'));
    const project = join(root, 'project');
    const target = join(root, 'target');
    const reference = join(root, 'reference');
    mkdirSync(project);
    mkdirSync(target);
    mkdirSync(reference);
    writeFileSync(join(target, 'SKILL.md'), 'target skill');
    writeFileSync(join(reference, 'SKILL.md'), 'reference skill');
    const pair = createPairedWorkspaces(project, target, 'codex', reference);
    try {
        assert.equal(readFileSync(join(pair.treatment, '.agents', 'skills', 'target', 'SKILL.md'), 'utf8'), 'target skill');
        assert.equal(readFileSync(join(pair.baseline, '.agents', 'skills', 'reference', 'SKILL.md'), 'utf8'), 'reference skill');
        assert.equal(existsSync(join(pair.baseline, '.agents', 'skills', 'target')), false);
        assert.equal(existsSync(join(pair.treatment, '.agents', 'skills', 'reference')), false);
    } finally {
        pair.cleanup();
        rmSync(root, {recursive: true, force: true});
    }
});
