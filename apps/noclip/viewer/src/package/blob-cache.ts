/** best-effort storage of immutable package blobs, before decompression */
export interface BlobCache {
	/**
	 * @param keys credential-free piece identities, including package, archive, size and range
	 * @returns independently transferable buffers in request order, with `undefined` for misses
	 */
	read(keys: readonly string[]): Promise<(ArrayBuffer | undefined)[]>;
	/**
	 * @param entries stored bytes under the same keys as {@link read}; buffers may be transferred immediately
	 *   after this call, without waiting for the transaction to commit
	 */
	write(entries: readonly { key: string; bytes: Uint8Array<ArrayBuffer> }[]): void;
}

const BUDGET = 512 * 1024 * 1024;
// piece keys are strings. the numeric key holds the total and has no entry in the eviction index.
const TOTAL = 0;

interface PieceInfo {
	key: string;
	size: number;
	written: number;
}

// keep accounting and eviction in the writer's transaction so tabs share one budget. page through
// just the oldest metadata, never the payloads; hits don't need to update recency.
const trim = (pieces: IDBObjectStore, info: IDBObjectStore, total: number): void => {
	if (total <= BUDGET) {
		info.put(total, TOTAL);
		return;
	}
	const oldest: IDBRequest<PieceInfo[]> = info.index('written').getAll(undefined, 64);
	oldest.onsuccess = () => {
		if (oldest.result.length === 0) {
			info.transaction.abort();
			return;
		}
		let remaining = total;
		for (const { key, size } of oldest.result) {
			pieces.delete(key);
			info.delete(key);
			remaining -= size;
			if (remaining <= BUDGET) {
				break;
			}
		}
		trim(pieces, info, remaining);
	};
};

const blobCache = (db: IDBDatabase): BlobCache => {
	let closed = false;
	let writable = true;
	db.onversionchange = () => {
		closed = true;
		db.close();
	};
	db.addEventListener('close', () => {
		closed = true;
	});
	return {
		read(keys) {
			const { promise, resolve } = Promise.withResolvers<(ArrayBuffer | undefined)[]>();
			const miss = () => resolve(keys.map(() => undefined));
			if (closed || keys.length === 0) {
				miss();
				return promise;
			}
			try {
				const tx = db.transaction('pieces', 'readonly');
				const pieces = tx.objectStore('pieces');
				const reads = keys.map((key) => pieces.get(key));
				tx.addEventListener('abort', miss);
				tx.oncomplete = () => {
					resolve(reads.map(({ result }) => (result instanceof ArrayBuffer ? result : undefined)));
				};
			} catch {
				miss();
			}
			return promise;
		},
		write(entries) {
			if (closed || !writable || entries.length === 0) {
				return;
			}
			let tx: IDBTransaction | undefined;
			try {
				tx = db.transaction(['pieces', 'info'], 'readwrite', { durability: 'relaxed' });
				// quota can be smaller than our budget. stop submitting writes but keep serving hits.
				tx.addEventListener('abort', () => {
					writable = false;
				});
				const pieces = tx.objectStore('pieces');
				const info = tx.objectStore('info');
				const written = Date.now();
				let delta = 0;
				for (const { key, bytes } of entries) {
					// charge for small records too, not just the payload
					const size = bytes.byteLength + 2 * key.length + 256;
					if (bytes.byteLength === 0 || delta + size > BUDGET) {
						continue;
					}
					// put snapshots synchronously. only a subrange needs a copy to exclude adjacent bytes.
					const { buffer, byteOffset, byteLength } = bytes;
					pieces.put(
						byteLength === buffer.byteLength ? buffer : buffer.slice(byteOffset, byteOffset + byteLength),
						key,
					);
					const previous: IDBRequest<PieceInfo | undefined> = info.get(key);
					previous.onsuccess = () => {
						delta -= previous.result?.size ?? 0;
					};
					info.put({ key, size, written }, key);
					delta += size;
				}
				// requests run in order, so all replacement sizes are known by this callback.
				const total: IDBRequest<number | undefined> = info.get(TOTAL);
				total.onsuccess = () => trim(pieces, info, (total.result ?? 0) + delta);
			} catch {
				tx?.abort();
				writable = false;
			}
		},
	};
};

/** @returns the origin's shared blob cache, or `null` if IndexedDB is unavailable or blocked */
export const openBlobCache = (): Promise<BlobCache | null> => {
	const { promise, resolve } = Promise.withResolvers<BlobCache | null>();
	let request: IDBOpenDBRequest;
	try {
		// preserve existing texture entries; all streamed blobs use the same key and schema.
		request = indexedDB.open('endfield-noclip-textures', 1);
	} catch {
		resolve(null);
		return promise;
	}
	let blocked = false;
	request.onblocked = () => {
		blocked = true;
		resolve(null);
	};
	request.addEventListener('error', () => resolve(null));
	request.onupgradeneeded = () => {
		request.result.createObjectStore('pieces');
		request.result.createObjectStore('info').createIndex('written', 'written');
	};
	request.onsuccess = () => {
		if (blocked) {
			request.result.close();
			return;
		}
		resolve(blobCache(request.result));
	};
	return promise;
};
