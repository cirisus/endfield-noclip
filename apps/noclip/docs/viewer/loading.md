# loading a package

## sources

packages are read through three source kinds, each supporting whole-file, single byte-range, and
multi-range reads:

- **HTTP**: dev/preview server or any static host; issues single or multi-range HTTP requests,
  tolerating servers that ignore `Range`.
- **File System Access**: folder picked via `showDirectoryPicker`, or a package copied into OPFS.
- **file list**: `<input webkitdirectory>` fallback when `showDirectoryPicker` is unavailable.

multi-range reads over HTTP:

- sends `Range: bytes=a-b,c-d,…` and parses `multipart/byteranges` responses by each part's
  `Content-Range` (tolerating server reordering or merging).
- some hosts return the whole file or a single range instead (e.g. Amazon S3; nginx and Apache
  return multipart; others unsurveyed). on the first non-multipart response, the reader drops the
  body unread and permanently falls back to one request per range.
- cross-origin hosts must allow the `Range` request header in CORS preflight (single-range requests
  skip preflight).

change detection:

- every range read checks the archive size against the manifest. a size mismatch stops shard
  fetching, keeps resident content drawn, and offers a reload in the stats panel.
- this checks size only (same-sized edits go undetected). repacks normally change
  [archive names](../package-format.md#layout), so an open tab usually hits a missing-file error
  when old archives are deleted.

where both `showDirectoryPicker` and OPFS exist, "copy into browser storage" imports a picked folder
into OPFS (skipping `debug/`, which the viewer never reads).

## dev package server

a Vite plugin serves extracted packages under `/packages/` in both `vite dev` and `vite preview`.
the root defaults to `out/`; override with `NOCLIP_PACKAGES=/path`.

- static files support `Range`, `ETag`, `Last-Modified`, and `cache-control: no-cache`. production
  deployments need range support and revalidation for `core.czar` (fixed name; other archives have
  content-derived names).
- the packer writes a `core.czar.br` sibling. dev/preview serves it as `Content-Encoding: br`
  for whole core requests accepting Brotli; ranges and local reads use the original archive.
  on a static host enable precompressed Brotli with `Vary: Accept-Encoding` for `core.czar`
  only. packages without a sibling still load unchanged.
- multi-range `GET` requests (`bytes=a-b,c-d,…`) are answered as `multipart/byteranges` in requested
  order.
- `GET /packages/index.json` (dev-only) lists non-hidden subdirectories containing a core archive
  and its size, skipping packer staging/replaced directories.

## opening

1. read `core.czar`, verify manifest format and version, and decode all core tables.
2. shard JSON headers are never fetched: the blob table gives each blob's offset within its
   archive's data section (whose start is in the manifest), so each blob takes one range read.
3. build the tile tree, texture store, stream manager, and selectors, and pin the coarse layer
   ([residency](streaming.md#residency-and-budgets)).
4. pick the initial level and pose the camera over it.

if a package has no converted geometry (`--no-assets`), instances draw as boxes. terrain page sizes
must match `package-format` constants; any other size fails that blob.

## decode workers and zstd

2–4 module workers (half the hardware threads, clamped) decompress blobs and build GPU-ready arrays,
assigning each job to the least busy worker:

- **queueing.** each worker holds at most 64 jobs; excess jobs wait in the pool so unloading a
  package drops unstarted work. worker results reach the main thread only between frames, so 64
  in-flight jobs per worker prevents worker starvation (a map02 teleport settled in 0.9 s vs 2.4 s
  with 4 per worker).
- **zero-copy transfers.** each coalesced range read (or core blob copy) transfers once to the
  worker taking its first job, and all later jobs from that buffer route to the same worker. the
  buffer stays in memory until all jobs referencing it finish or are dropped. only uncompressed
  texture, layer, and irradiance blobs that share a read are copied out on the worker to transfer
  back (a few KiB vs tens of MB on the main thread; ~1/3 of blobs share a read during map02
  flights).

worker outputs by blob kind:

| kind                       | worker output                                                                                                                                                 |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| heights                    | raw `u16` samples, padded to whole words for storage buffers                                                                                                  |
| instances                  | instance rows, per-row cull data, `(chain, first, count)` runs, decal placements, spinning/water-riding rows, and mesh-selection bounds                       |
| geometry                   | meshopt-decoded vertex streams (quantized positions, octahedral normals, UV0, UV1, tangents, colours), 4-byte-padded indices, UV transforms, and skin buffers |
| surface                    | separate albedo and normal BC3 buffers                                                                                                                        |
| splat                      | control, tint, and index arrays                                                                                                                               |
| texture, layer, irradiance | decompressed bytes as stored, or RGBA8 / `rgb9e5ufloat` mip bytes decoded via `createImageBitmap` + `OffscreenCanvas` for `BlobCodec.Avif` blobs; `rgba8` textures skip intermediate mip pieces on direct jumps and synthesize missing coarser levels locally |

a 16-bit UV set stays `unorm16x2` (dequantized in the vertex shader) unless the mesh's other UV set
is float, in which case both become `float32x2`. a mesh without UV1 aliases UV0.

zstd decompression uses WASM (~10× faster than JS on textures) and verifies decoded length to catch
short frames.

## URL parameters

| parameter | meaning                                                                                                                    |
| --------- | -------------------------------------------------------------------------------------------------------------------------- |
| `package` | dev package name (served from `/packages/<name>/`), or a directory URL/path starting with `/`, `./`, `../`, or `http(s):/` |
| `level`   | initial level id to pose over; falls back to the first level with instances if missing or empty                            |
| `mode`    | `3d` skips an optional pre-baked `tour/manifest.json` and opens the full WebGPU 3D viewer directly                         |
| `probe`   | initial probe id when opening a package in lightweight panoramic tour mode                                                 |

the app syncs `package`, `level`, `mode`, and `probe` via `history.replaceState` so reloads and
shared links reopen the same view (all levels render either way in 3D mode; see
[levels](streaming.md#levels)). local folder packages omit `package`.

## panoramic tour entry

a package may include an offline-baked `tour/manifest.json` and 3×2 AVIF cubemap colour/depth
atlases under `tour/probes/` (generated offline via `apps/noclip/packer/src/bake-tour.ts`). when
present and `mode=3d` is unset, `main.tsx` boots a zero-React, zero-TypeGPU WebGL2 360° + 6-DoF
depth-raymarched tour without downloading `core.czar` or the 3D bundle; clicking **进入自由 3D 漫游**
or **打开本地包（零流量 3D）** lazy-loads the full WebGPU 3D viewer at the current camera pose.
