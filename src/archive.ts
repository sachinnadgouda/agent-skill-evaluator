import {lstatSync, readFileSync} from 'node:fs';
import {posix} from 'node:path';
import {inflateRawSync} from 'node:zlib';

const maxArchiveBytes = 100 * 1024 * 1024;
const maxEntryBytes = 20 * 1024 * 1024;
const maxEntries = 10_000;

function unsafe(message: string): never {
    throw new Error(message);
}

function checkRange(data: Buffer, offset: number, length: number): void {
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > data.length) {
        unsafe('invalid zip archive: truncated or invalid entry');
    }
}

function u16(data: Buffer, offset: number): number {
    checkRange(data, offset, 2);
    return data.readUInt16LE(offset);
}

function u32(data: Buffer, offset: number): number {
    checkRange(data, offset, 4);
    return data.readUInt32LE(offset);
}

function u64(data: Buffer, offset: number): number {
    checkRange(data, offset, 8);
    const value = data.readBigUInt64LE(offset);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) unsafe('invalid zip archive: excessive size or offset');
    return Number(value);
}

function crc32(data: Buffer): number {
    let crc = 0xffffffff;
    for (const byte of data) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
    return (crc ^ 0xffffffff) >>> 0;
}

export function validateArchiveEntryName(name: string): void {
    if (!name || name.includes('\0') || name.includes('\\') || name.startsWith('/')) unsafe(`archive entry has an unsafe path ${JSON.stringify(name)}`);
    if (name.split('/').includes('..')) unsafe(`archive entry contains a parent path segment: ${JSON.stringify(name)}`);
    if (/^[A-Za-z]:/.test(name)) unsafe(`archive entry has an absolute drive path ${JSON.stringify(name)}`);
    const clean = posix.normalize(name);
    if (clean === '.' || clean === '..' || clean.startsWith('../')) unsafe(`archive entry escapes its extraction root: ${JSON.stringify(name)}`);
}

export function validateArchive(filename: string): void {
    const info = lstatSync(filename);
    if (info.isSymbolicLink() || !info.isFile()) unsafe('archive must be a regular, non-symlink file');
    if (info.size > maxArchiveBytes) unsafe(`archive exceeds ${maxArchiveBytes} byte limit`);
    const data = readFileSync(filename);
    if (data.length > maxArchiveBytes) unsafe(`archive exceeds ${maxArchiveBytes} byte limit`);
    let end = -1;
    for (let i = data.length - 22; i >= Math.max(0, data.length - 22 - 65535); i--) {
        if (u32(data, i) === 0x06054b50 && i + 22 + u16(data, i + 20) === data.length) {
            end = i;
            break;
        }
    }
    if (end < 0) unsafe('invalid zip archive: missing end record');
    if (u16(data, end + 4) !== 0 || u16(data, end + 6) !== 0) unsafe('invalid zip archive: multi-disk archives are unsupported');
    let entries = u16(data, end + 10);
    let centralSize = u32(data, end + 12);
    let centralOffset = u32(data, end + 16);
    if (u16(data, end + 8) !== entries) unsafe('invalid zip archive: inconsistent entry counts');
    if (entries === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
        const locator = end - 20;
        if (locator < 0 || u32(data, locator) !== 0x07064b50 || u32(data, locator + 4) !== 0 || u32(data, locator + 16) !== 1) unsafe('invalid zip archive: invalid zip64 locator');
        const record = u64(data, locator + 8);
        if (u32(data, record) !== 0x06064b50 || u64(data, record + 4) < 44 || u32(data, record + 16) !== 0 || u32(data, record + 20) !== 0) unsafe('invalid zip archive: invalid zip64 record');
        entries = u64(data, record + 32);
        if (u64(data, record + 24) !== entries) unsafe('invalid zip archive: inconsistent zip64 entry counts');
        centralSize = u64(data, record + 40);
        centralOffset = u64(data, record + 48);
    }
    if (entries > maxEntries) unsafe(`archive exceeds ${maxEntries} entry limit`);
    checkRange(data, centralOffset, centralSize);
    if (centralOffset + centralSize > end) unsafe('invalid zip archive: central directory overlaps end record');
    let offset = centralOffset;
    let total = 0;
    for (let i = 0; i < entries; i++) {
        if (u32(data, offset) !== 0x02014b50) unsafe('invalid zip archive: invalid central directory entry');
        checkRange(data, offset, 46);
        const creator = u16(data, offset + 4) >>> 8;
        const flags = u16(data, offset + 8);
        const method = u16(data, offset + 10);
        const expectedCrc = u32(data, offset + 16);
        let compressed = u32(data, offset + 20);
        let uncompressed = u32(data, offset + 24);
        const nameLength = u16(data, offset + 28);
        const extraLength = u16(data, offset + 30);
        const commentLength = u16(data, offset + 32);
        const disk = u16(data, offset + 34);
        const attributes = u32(data, offset + 38);
        let localOffset = u32(data, offset + 42);
        const nameStart = offset + 46;
        checkRange(data, nameStart, nameLength + extraLength + commentLength);
        const nameBytes = data.subarray(nameStart, nameStart + nameLength);
        const name = nameBytes.toString('utf8');
        validateArchiveEntryName(name);
        let extra = nameStart + nameLength;
        const extraEnd = extra + extraLength;
        let zip64Found = false;
        while (extra < extraEnd) {
            if (extra + 4 > extraEnd) unsafe('invalid zip archive: truncated extra field');
            const id = u16(data, extra);
            const size = u16(data, extra + 2);
            extra += 4;
            if (extra + size > extraEnd) unsafe('invalid zip archive: truncated extra field');
            if (id === 1) {
                let cursor = extra;
                const next = () => {
                    if (cursor + 8 > extra + size) unsafe('invalid zip archive: truncated zip64 field');
                    const value = u64(data, cursor);
                    cursor += 8;
                    return value;
                };
                if (uncompressed === 0xffffffff) uncompressed = next();
                if (compressed === 0xffffffff) compressed = next();
                if (localOffset === 0xffffffff) localOffset = next();
                zip64Found = true;
            }
            extra += size;
        }
        if ((compressed === 0xffffffff || uncompressed === 0xffffffff || localOffset === 0xffffffff) && !zip64Found) unsafe('invalid zip archive: missing zip64 field');
        if (disk !== 0) unsafe('invalid zip archive: multi-disk archives are unsupported');
        const mode = creator === 3 ? attributes >>> 16 : 0;
        const kind = mode & 0xf000;
        const directory = name.endsWith('/');
        if (kind !== 0 && kind !== 0x8000 && kind !== 0x4000 || (kind === 0x4000 && !directory) || (kind === 0x8000 && directory)) unsafe(`archive entry ${JSON.stringify(name)} has an unsafe file type`);
        if (uncompressed > maxEntryBytes) unsafe(`archive entry ${JSON.stringify(name)} exceeds ${maxEntryBytes} byte uncompressed limit`);
        total += uncompressed;
        if (total > maxArchiveBytes) unsafe(`archive exceeds ${maxArchiveBytes} byte total uncompressed limit`);
        if (flags & 1) unsafe(`archive entry ${JSON.stringify(name)} is encrypted`);
        if (u32(data, localOffset) !== 0x04034b50) unsafe('invalid zip archive: invalid local header');
        const localNameLength = u16(data, localOffset + 26);
        const localExtraLength = u16(data, localOffset + 28);
        const contentOffset = localOffset + 30 + localNameLength + localExtraLength;
        checkRange(data, localOffset + 30, localNameLength + localExtraLength);
        checkRange(data, contentOffset, compressed);
        if (contentOffset + compressed > centralOffset || !data.subarray(localOffset + 30, localOffset + 30 + localNameLength).equals(nameBytes) ||
            u16(data, localOffset + 6) !== flags || u16(data, localOffset + 8) !== method) unsafe('invalid zip archive: inconsistent local entry');
        if (!directory) {
            let content: Buffer;
            try {
                if (method === 0) content = data.subarray(contentOffset, contentOffset + compressed);
                else if (method === 8) content = inflateRawSync(data.subarray(contentOffset, contentOffset + compressed), {maxOutputLength: maxEntryBytes + 1});
                else unsafe(`unsupported compression method for archive entry ${JSON.stringify(name)}`);
            } catch (error) {
                unsafe(`read archive entry ${JSON.stringify(name)}: ${error instanceof Error ? error.message : String(error)}`);
            }
            if (content.length !== uncompressed || content.length > maxEntryBytes || crc32(content) !== expectedCrc) unsafe(`archive entry ${JSON.stringify(name)} has an invalid size or checksum`);
        }
        offset = nameStart + nameLength + extraLength + commentLength;
        if (offset > centralOffset + centralSize) unsafe('invalid zip archive: central directory entry exceeds its bounds');
    }
    if (offset !== centralOffset + centralSize) unsafe('invalid zip archive: inconsistent central directory size');
}
