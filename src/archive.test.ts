import {mkdtempSync, existsSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {deflateRawSync} from 'node:zlib';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {validateArchive} from './archive.js';

function zip(name: string, mode = 0o100644, deflated = false): Buffer {
    const filename = Buffer.from(name);
    const content = Buffer.from('x');
    const compressed = deflated ? deflateRawSync(content) : content;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(deflated ? 8 : 0, 8);
    local.writeUInt32LE(0x8cdc1683, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(1, 22);
    local.writeUInt16LE(filename.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(deflated ? 8 : 0, 10);
    central.writeUInt32LE(0x8cdc1683, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(1, 24);
    central.writeUInt16LE(filename.length, 28);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(1, 8);
    end.writeUInt16LE(1, 10);
    end.writeUInt32LE(central.length + filename.length, 12);
    end.writeUInt32LE(local.length + filename.length + compressed.length, 16);
    return Buffer.concat([local, filename, compressed, central, filename, end]);
}

test('archive validation allows safe entries without extracting', () => {
    const root = mkdtempSync(join(tmpdir(), 'skill-eval-archive-'));
    try {
        const file = join(root, 'fixture.zip');
        writeFileSync(file, zip('skill/SKILL.md'));
        assert.doesNotThrow(() => validateArchive(file));
        writeFileSync(file, zip('skill/SKILL.md', 0o100644, true));
        assert.doesNotThrow(() => validateArchive(file));
        assert.equal(existsSync(join(root, 'skill')), false);
    } finally { rmSync(root, {recursive: true, force: true}); }
});

test('archive validation rejects unsafe paths, symlinks, corruption and oversized entries', () => {
    const root = mkdtempSync(join(tmpdir(), 'skill-eval-archive-'));
    try {
        const file = join(root, 'fixture.zip');
        for (const name of ['../outside', '/absolute', 'C:/outside', 'dir\\..\\outside']) {
            writeFileSync(file, zip(name));
            assert.throws(() => validateArchive(file), /archive entry/, name);
        }
        writeFileSync(file, zip('link', 0o120777));
        assert.throws(() => validateArchive(file), /unsafe file type/);
        writeFileSync(file, Buffer.from('not a zip'));
        assert.throws(() => validateArchive(file), /invalid zip/);
        const corrupt = zip('safe');
        corrupt[34] ^= 1;
        writeFileSync(file, corrupt);
        assert.throws(() => validateArchive(file), /checksum/);
        const oversized = zip('safe');
        oversized.writeUInt32LE(21 * 1024 * 1024, 30 + 4 + 1 + 24);
        writeFileSync(file, oversized);
        assert.throws(() => validateArchive(file), /uncompressed limit/);
        writeFileSync(file, zip('safe'));
        const link = join(root, 'link.zip');
        symlinkSync(file, link);
        assert.throws(() => validateArchive(link), /non-symlink/);
    } finally { rmSync(root, {recursive: true, force: true}); }
});

test('validate-archive CLI preserves success, rejection and missing-path exit codes', () => {
    const root = mkdtempSync(join(tmpdir(), 'skill-eval-archive-cli-'));
    const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
    const file = join(root, 'fixture.zip');
    const run = (path: string) => spawnSync(process.execPath, [cli, 'validate-archive', path], {encoding: 'utf8'});
    try {
        assert.equal(run(file).status, 2);
        writeFileSync(file, zip('skill/SKILL.md', 0o100644, true));
        assert.equal(run(file).status, 0);
        writeFileSync(file, zip('../outside'));
        const rejected = run(file);
        assert.equal(rejected.status, 1);
        assert.match(rejected.stderr, /parent path/);
    } finally { rmSync(root, {recursive: true, force: true}); }
});
