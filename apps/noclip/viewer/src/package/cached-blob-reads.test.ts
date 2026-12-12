import assert from 'node:assert/strict';
import { it } from 'node:test';

import type { BlobCache } from './blob-cache.ts';
import { readBlobRanges } from './cached-blob-reads.ts';
import type { ByteRange } from './package-source.ts';

const archive = 'https://example.org/map/textures-abc.czar';
const ranges: ByteRange[] = [
	{ offset: 1, length: 2, fileSize: 12 },
	{ offset: 5, length: 1, fileSize: 12 },
	{ offset: 8, length: 2, fileSize: 12 },
];
const data = Uint8Array.from({ length: 12 }, (_, i) => i);
const blob = ({ offset, length }: ByteRange) => data.subarray(offset, offset + length);

const setup = () => {
	const stored = new Map<string, ArrayBuffer>();
	const reads: number[] = [];
	const writes: number[] = [];
	const requests: ByteRange[][] = [];
	const cache: BlobCache = {
		async read(keys) {
			reads.push(keys.length);
			return keys.map((key) => stored.get(key)?.slice(0));
		},
		write(entries) {
			writes.push(entries.length);
			for (const { key, bytes } of entries) {
				stored.set(key, bytes.slice().buffer);
			}
		},
	};
	const options = {
		cache,
		archive,
		ranges,
		signal: new AbortController().signal,
		async fetchRanges(missing: readonly ByteRange[]) {
			requests.push([...missing]);
			return missing.map(blob);
		},
	};
	return { options, reads, writes, requests };
};

it('fetches only misses in one batch and keeps the cache intact across worker transfers', async () => {
	const { options, reads, writes, requests } = setup();
	const middle = [ranges[1]];
	await readBlobRanges({ ...options, ranges: middle });
	const mixed = await readBlobRanges(options);
	assert.deepEqual(mixed, ranges.map(blob));
	for (const bytes of mixed) {
		assert.equal(bytes.buffer.byteLength, bytes.length);
		bytes.buffer.transfer();
	}
	assert.deepEqual(await readBlobRanges(options), ranges.map(blob));
	assert.deepEqual(reads, [1, 3, 3]);
	assert.deepEqual(requests, [middle, [ranges[0], ranges[2]]]);
	assert.deepEqual(writes, [1, 2]);
});

it('does not reuse bytes from another archive URL, file size or range', async () => {
	const { options, requests } = setup();
	await readBlobRanges(options);
	const resized = ranges.map((range) => ({ ...range, fileSize: 13 }));
	const shorter = [{ ...ranges[0], length: 1 }];
	await readBlobRanges({ ...options, archive: 'https://example.org/other/textures-abc.czar' });
	await readBlobRanges({ ...options, ranges: resized });
	await readBlobRanges({ ...options, ranges: shorter });
	await readBlobRanges(options);
	assert.deepEqual(requests, [ranges, ranges, resized, shorter]);
});

it('refetches wrong-sized and detached cache entries without losing a good hit', async () => {
	const { options, requests, writes } = setup();
	const detached = new ArrayBuffer(2);
	detached.transfer();
	options.cache.read = async () => [new ArrayBuffer(3), blob(ranges[1]).slice().buffer, detached];
	assert.deepEqual(await readBlobRanges(options), ranges.map(blob));
	assert.deepEqual(requests, [[ranges[0], ranges[2]]]);
	assert.deepEqual(writes, [2]);
});

it('keeps repeated hit buffers independently transferable', async () => {
	const { options, requests } = setup();
	const hit = blob(ranges[0]).slice().buffer;
	options.cache.read = async () => [hit, hit];
	const [first, second] = await readBlobRanges({ ...options, ranges: [ranges[0], ranges[0]] });
	first.buffer.transfer();
	assert.deepEqual(second, blob(ranges[0]));
	assert.deepEqual(requests, []);
});

it('returns fetched blobs when cache reads and writes fail', async () => {
	const { options, requests } = setup();
	options.cache.read = async () => {
		throw new Error('unavailable');
	};
	options.cache.write = () => {
		throw new Error('quota exceeded');
	};
	assert.deepEqual(await readBlobRanges(options), ranges.map(blob));
	assert.deepEqual(requests, [ranges]);
});

it('rejects an abort both before and during an all-hit lookup', async () => {
	const { options, reads, requests } = setup();
	await readBlobRanges(options);
	const controller = new AbortController();
	const abortable = { ...options, signal: controller.signal };
	const pending = readBlobRanges(abortable);
	controller.abort();
	await assert.rejects(pending, controller.signal.reason);
	await assert.rejects(readBlobRanges(abortable), controller.signal.reason);
	assert.deepEqual(reads, [3, 3]);
	assert.deepEqual(requests, [ranges]);
});

it('does not cache a fetch that completes after abort', async () => {
	const { options, writes } = setup();
	const controller = new AbortController();
	const fetchRanges = async () => {
		controller.abort();
		return ranges.map(blob);
	};
	await assert.rejects(readBlobRanges({ ...options, signal: controller.signal, fetchRanges }), {
		name: 'AbortError',
	});
	assert.deepEqual(writes, []);
});

it('rejects missing, extra or wrong-sized responses without storing even the valid prefix', async () => {
	const { options, writes } = setup();
	const [a, b, c] = ranges.map(blob);
	for (const response of [
		[a, b],
		[a, b, c, c],
		[a, b, b],
		[a, a, c],
	]) {
		await assert.rejects(readBlobRanges({ ...options, fetchRanges: async () => response }), /blob/);
	}
	assert.deepEqual(writes, []);
});

it('propagates the original network failure without writing to the cache', async () => {
	const { options, writes } = setup();
	const failure = new Error('archive unavailable');
	const fetchRanges = async () => {
		throw failure;
	};
	await assert.rejects(readBlobRanges({ ...options, fetchRanges }), (error) => error === failure);
	assert.deepEqual(writes, []);
});
