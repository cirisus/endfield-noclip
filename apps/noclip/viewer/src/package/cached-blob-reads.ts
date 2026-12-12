import type { BlobCache } from './blob-cache.ts';
import type { ByteRange } from './package-source.ts';

type Bytes = Uint8Array<ArrayBuffer>;

/**
 * @param options one range per stored blob in an immutable archive, identified by its canonical URL.
 *   `fetchRanges` reads the misses in order, using the caller's signal
 * @returns the ranges in caller order, each in its own transferable buffer
 * @throws if aborted, or if the source fails or returns incomplete data
 */
export const readBlobRanges = async ({
	cache,
	archive,
	ranges,
	signal,
	fetchRanges,
}: {
	cache: BlobCache;
	archive: string;
	ranges: readonly ByteRange[];
	signal: AbortSignal;
	fetchRanges: (ranges: readonly ByteRange[]) => Promise<Bytes[]>;
}): Promise<Bytes[]> => {
	signal.throwIfAborted();
	if (ranges.length === 0) {
		return [];
	}
	const keys = ranges.map(({ fileSize, offset, length }) => `${archive}:${fileSize}:${offset}:${length}`);
	let cached: (ArrayBuffer | undefined)[];
	try {
		cached = await cache.read(keys);
	} catch {
		cached = [];
	}
	signal.throwIfAborted();

	// transferring one blob to a decode worker must not detach another blob's bytes.
	const buffers = new Set<ArrayBuffer>();
	const independent = (bytes: Bytes): Bytes => {
		if (bytes.byteLength !== bytes.buffer.byteLength || buffers.has(bytes.buffer)) {
			return new Uint8Array(bytes);
		}
		buffers.add(bytes.buffer);
		return bytes;
	};
	const result: Bytes[] = [];
	const misses: number[] = [];
	for (const [i, range] of ranges.entries()) {
		const hit = cached[i];
		if (hit instanceof ArrayBuffer && !hit.detached && hit.byteLength === range.length) {
			result[i] = independent(new Uint8Array(hit));
		} else {
			misses.push(i);
		}
	}
	if (misses.length === 0) {
		return result;
	}

	const fetched = await fetchRanges(misses.map((i) => ranges[i]));
	signal.throwIfAborted();
	if (fetched.length !== misses.length) {
		throw new Error(`${archive}: received ${fetched.length} of ${misses.length} blob ranges`);
	}
	const entries = misses.map((i, j) => {
		const bytes = fetched[j];
		const { offset, length } = ranges[i];
		if (bytes?.byteLength !== length || bytes.buffer.detached) {
			throw new Error(`${archive}: expected ${length} blob bytes at ${offset}`);
		}
		result[i] = independent(bytes);
		return { key: keys[i], bytes: result[i] };
	});
	try {
		cache.write(entries);
	} catch {
		// storage failure must not discard a successful fetch.
	}
	signal.throwIfAborted();
	return result;
};
