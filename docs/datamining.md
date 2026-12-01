# datamining

`packages/cli` (`pnpm ef`) is a node CLI over `@endfield/install` and `@endfield/formats` that reads
and queries a local Endfield install. for game formats and behavior, see [game-data](game-data/).
for packing and inspecting noclip viewer scenes, see
[apps/noclip/docs/packing.md](../apps/noclip/docs/packing.md).

## running it

node and pnpm come from mise (`mise.toml`). node executes TypeScript sources directly with no build
step.

```sh
pnpm ef init --game <install root or Endfield_Data> [--keys-from <dir>...]
pnpm ef data paths 'water.*material' --limit 50 --json
pnpm ef data table DungeonTable --limit 20
pnpm ef bundle find --class Shader --group initial --limit 20
pnpm ef --help
```

pass `--help` / `-h` or `help <command> [subcommand]` for full usage without requiring a config or
install. every install-reading command accepts `--config <file>` (default `endfield.local.json` at
the repository root).

| command   | purpose                                                                                |
| --------- | -------------------------------------------------------------------------------------- |
| `init`    | writes `endfield.local.json` with `Endfield_Data` path and validated keys              |
| `vfs`     | lists VFS groups/files and extracts logical files                                      |
| `bundle`  | inspects bundle headers, dumps objects, extracts `.resS` streams, and searches bundles |
| `data`    | searches path catalogs, resolves hashes, and decodes SparkBuffer tables & interactives |
| `inspect` | decodes and summarizes a shader, mesh, or texture (with KTX2/DDS/PNG export)           |

run `pnpm ef <command> [subcommand] --help` for full flags, choices, and defaults.

## local config and keys

`endfield.local.json` stores `gameData` (the `Endfield_Data` path) and container keys (`keys.vfsKey`
for catalogs and encrypted logical files; `keys.bundle` for the bundle cipher). it matches
gitignored `*.local.json` and is written mode 0600 ([decisions](architecture.md#decisions)). shape
and key lengths are validated on load.

`pack` also reads `Endfield_Data/il2cpp_data/Metadata/global-metadata.dat` and `GameAssembly.dll`
(beside `Endfield_Data`) to derive the [MemoryPack](#memorypack-data) schema at runtime (<1 s, never
saved to disk).

`init` builds keys in three steps:

1. **derive from install**: recover the bundle cipher's S-box, key, and IV from the client, and
   search for `chainXor`.
2. **import missing keys (`--keys-from`)**: read keys not recoverable from the install (VFS key, and
   `chainXor` when not found, as in the current client) from local tool checkouts
   (Endfield-map-extractor for VFS key, AnimeStudio for bundle cipher). without `--keys-from`,
   `init` fails naming the missing key.
3. **validate before saving**: verify `vfsKey` decrypts a `.blc` catalog into a valid layout, and
   the bundle cipher decrypts/decompresses the first data block of several small bundles into a
   valid SerializedFile header. any failure aborts. `init` then reopens the VFS with the final keys
   and mounts the Bundle group.

## container layers

the install is read through three nested layers (formats in
[containers.md](game-data/containers.md)): `formats` decodes bytes, while `extractor` adds file
handles, caching, and cross-file lookups.

- **VFS**: reads verify MD5 by default; verification is skipped for large or high-volume files whose
  own framing already validates them (StringPathHash tables, LZ4-framed chunk payloads).
  `Persistent/index_main.json` and `CompressData.bin` are unused.
- **bundles**: reads headers/directories and decodes only blocks overlapping a requested byte range.
  descrambling is ported from AnimeStudio. the decompressed `manifest.hgmmap` is cached in
  `.cache/install/` keyed by its catalog MD5 so repeated CLI runs skip Brotli decompression (~430
  ms).
- **IL2CPP metadata**: detects the extra `i32` per type-definition row by row size and feeds the
  MemoryPack schema reader.

### asset resolution

world data references assets by 64-bit path hash. StringPathHash tables map hashes to paths (main
table first, then initial); the bundle manifest maps paths to bundles and dependency closures
([lookup tables](game-data/assets.md#lookup-tables)).

because the [path hash function](game-data/assets.md#open) isn't ported, path → hash decodes paths
of matching length in both tables (first lookup indexes by length in <1 s; later lookups take ~1
ms). `data resolve <path|hash>` prints both directions, the holding bundle, and its dependencies.

resolving a hash or PPtr follows
[how a reference reaches an object](game-data/assets.md#how-a-reference-reaches-an-object):

- dependency directories open in batches and CAB locations are cached.
- sub-asset lookup checks the main asset and same-bundle preload pointers, skipping dependency
  preloads. unique lookups require exactly one match; missing containers, class mismatches,
  ambiguous sub-assets, and invalid preload ranges fail and record into the debug index.
- PPtrs into Unity built-in files resolve to the bundled copy of a
  [built-in mesh](game-data/assets.md#built-in-meshes) (Cube and Quad), looked up on first use; any
  other throws `FormatError` with its path id.
- assets reached via a prefab carry a direct bundle/CAB/path-id locator, bypassing path lookup.
  objects deduplicate and cache by `CAB-<hex>:<pathId>`.

### objects

Unity objects decode generically from their SerializedFile's TypeTree, so Hypergryph's custom fields
decode automatically without hardcoded class layouts. integers ≤32-bit and floats map to `number`,
64-bit integers (`m_PathID`) to `bigint`, byte arrays to zero-copy views, and other numeric arrays
to aligned typed arrays. class decoders validate expected field types and throw `FormatError` on
mismatch.

## decoders

decoders validate layouts during reading and throw on mismatch.

### asset classes

- **mesh**: decodes `Mesh` (class 43) vertex channels/streams, index buffer, and submeshes (reading
  `m_StreamData` if present), unpacking packed normals ([mesh](game-data/assets.md#mesh)) and
  exposing skin weights, bone indices, and bind pose counts. fails on unseen packing nibbles,
  partial triangles/quads in submeshes, collision-only meshes (`m_CollisionMeshBaked`), or
  `m_CompressedMesh` vertices.
  - **tangents**: f32 tangents are kept as is. for packed-normal meshes, the packer generates
    MikkTSpace tangents from the UV set used by normal-mapped materials (lowest set if materials
    disagree; [geometry blob](../apps/noclip/docs/package-format.md#geometry-blob-mesh-efgm)).
    disagreements are counted in the report and listed in `debug/assets.json` (`tangentUvs`).
  - **sway & vertex offset**: meshes drawn with swaying materials use the strongest sway (weights in
    position W, grown bounds); meshes with texture vertex offsets use the farthest offset
    ([geometry blob](../apps/noclip/docs/package-format.md#geometry-blob-mesh-efgm)).
  - **VAT baking**: meshes drawn with a
    [vertex animation texture](game-data/materials.md#vertex-animation-textures) bake into skeletal
    meshes. conversion creates a bone per rigid piece (distinct UV1 + pivot) or soft point (distinct
    UV1 + rest position), or copies bone-animation matrices using UV2/UV3 bones and weights (bone 0
    holds static vertices). soft-body moving vertices get `+y` normals and `-x` tangents turned by
    their bones. sampling at each baked frame's midpoint makes negative speeds play backwards.
    meshes whose draws disagree on the animation, or that a renderer poses/animates, stay static
    with the reason in `debug/assets.json` (`unanimated`).
- **skin pose**: bakes linear blend skinning (bone matrix × bind pose per bone) into a static mesh.
  throws on missing influences, bad bone indices, or singular transforms. skinned prefab renderers
  use this for their authored pose unless a
  [looping clip](../apps/noclip/docs/packing/prefabs-and-interactives.md#looping-clips) animates
  their bones.
- **texture**: decodes `Texture2D`, `Cubemap`, `Texture2DArray`, `CubemapArray`, and `Texture3D`
  into level-major mip order, passing BC blocks unchanged. sRGB-ness comes from the texture, never
  the material slot. alpha-only textures (`TextureFormat` Alpha8, `GraphicsFormat` 54) store as
  `r8unorm` (shaders read red). formats without a WebGPU equivalent fail conversion and appear in
  the report and `assets.json`.
- **material and shader**: copies serialized `Material` state (shader PPtr, keywords, custom queue,
  tags, texture slots with scale/offset and HGRP `m_UVSetIndex`, floats, colours;
  [material and shader](game-data/assets.md#material-and-shader)). the packer overrides
  `m_UVSetIndex` with Lit shader UV-set floats where declared
  ([lit layers](game-data/materials.md#lit-layers)).
  - unresolvable texture PPtrs leave the slot empty, count as a `texture slot` failure, and appear
    in the material's debug row.
  - classification derives shader family (from shader name), blend kind, queue, alpha-test
    threshold, cull mode, and Lit normal/MRO layout, refining Unity's queue boundaries (≥2450 alpha
    test, ≥3000 transparent) using HGRP properties. it reads only properties declared by the shader
    (falling back to shader defaults), ignoring leftover properties from previous shaders (e.g.
    map02 Lit materials retaining LitTransparent's `_SurfaceType` and blend factors).
  - per-shader describers map classified materials to package
    [surfaces](../apps/noclip/docs/package-format.md#materials).
- **transform**: builds column-major TRS matrices using the game's Unity Euler order
  ([transform](game-data/assets.md#transform)).
- **lens flare data**: reads `LensFlareDataSRP` (which has no TypeTree;
  [lens flare](game-data/post-processing.md#lens-flare)) in SRP core 12 field order with 4-byte
  padded bools. curves store as keys; gradients store as colour and alpha keys.

### world

- **LevelConfig** ([LevelConfig](game-data/world.md#levelconfig)): verifies member counts (18 root,
  3 `defaultState`) and exact EOF.
- **MapConfig** ([MapConfig](game-data/world.md#mapconfig-and-the-ownership-grid)): scene-state
  conditions are covered in
  [MapConfig scene states](../apps/noclip/docs/packing/scene-controls.md#mapconfig-scene-states).
- **InitChunkData and StreamingChunkData**
  ([static scenery](game-data/world.md#static-scenery-initchunkdata-and-streamingchunkdata)):
  `InitChunkData` accepts only versions 47 and 49
  ([layout](game-data/world.md#initchunkdata-layout)) and throws on stride/count mismatches.
- **terrain** ([terrain](game-data/terrain.md)): validates that the mip chain fills the payload
  exactly.

**level partition**: cross-checks MapConfig `levelIds`, LevelConfig `levelGrids`, and entity-id
level tags ([the level partition](game-data/world.md#the-level-partition)), reporting disagreements
in `scene levels <map>`. `scene levels <map> --verify` checks tags by pivot majority vote (excluding
backdrop cells so skyline props don't outvote small levels). because ownership follows tag, not
position:

- `--level` filters by tag (clipping by cells or rects cuts real scenery)
- unowned cells are kept under their tag's level
- MapRegionTable polygons are UI overlays only, never clip volumes

### water

decoders for [water data](game-data/water.md):

- **surfaces**: component layout ported from An1X3R/Endfield-map-extractor (MIT). rejects zero
  masks, non-finite values, or missing bindings; deduplicates by id (first copy in filename order),
  unions chunk scene states, and resolves meshes uniquely.
- **configs**: keeps top-level numeric fields under serialized camelCase names, flags as 0/1, and
  Unity math structs as arrays. configs bind by asset key, never `materialIndex`
  ([surface `WaterConfig`](game-data/water.md#surface-waterconfig)). global water configs keep
  sectors with `sectorDataExists`, parse `(x, z)` from the path (`…/Sector/T_<x>_<z>.asset`) rather
  than array index, and convert signed `sectorDataAssetHashes` to unsigned 64-bit keys.
- **volumes**: decoded from LevelData via the [MemoryPack schema](#memorypack-data), along with
  floaters (interactives with component 39). skips files the schema can't decode (only Dijiang's,
  whose spaceship data contains an unwrapped tuple).
- **scripted fills**: extracts constant target fills (and the fill speed set immediately before a
  smooth move) from level scripts decoded for
  [script groups](../apps/noclip/docs/packing/scene-controls.md#script-groups). runtime-computed
  actions are skipped and counted (`waterScriptActionsComputed`). `WaterVolumeSetAmount` is treated
  as moving at the volume's speed (assumption: move vs snap is unverified).

`scene find <scene> --kind water` lists placements and volumes, `inspect water-config <ref>` dumps
configs, and `audit water <scene>` summarizes packed counts and errors. package layout is in
[water](../apps/noclip/docs/package-format.md#water).

### irradiance

parses the [irradiance volume](game-data/irradiance.md) and Dijiang's
[room bakes](game-data/irradiance.md#region-bakes) (compressed cells use one inverted-LZ4 block):

- accepts only index magics `0x03000004` and `0x03000003` (rejecting gacha/legacy indices) and skips
  the spatial hash header and pair table
- verifies records tile each payload contiguously from 0 and every payload has records (the packer
  also checks payload EOF)
- reads payload index from directory word 7, never filename order
- normalizes cell keys to the 8192 m layout (`0x03000004`, world 0 at 128)

package storage is in [irradiance cells](../apps/noclip/docs/package-format.md#irradiance-cells).

### MemoryPack data

decodes [level scripts](game-data/scene-states.md#level-scripts), interactive templates, and
LevelData using the runtime schema from IL2CPP metadata and `GameAssembly.dll`
([MemoryPack](game-data/containers.md#memorypack)). every level script, interactive template, and
LevelData interactive list in the client decodes cleanly.
