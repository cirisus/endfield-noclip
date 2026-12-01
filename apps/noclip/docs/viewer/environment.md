# environment

how the viewer blends [game-data/environment.md](../../../../docs/game-data/environment.md) volumes
at the camera and applies rain wetness.

## environment phases

package [phase sections](../packing/environments.md) keep the game's field names and feed lighting,
sky, fog, post-processing, and rain wetness; `wind` only clocks
[swaying cloth](materials.md#swaying-cloth). four unexplained fields
([game-data](../../../../docs/game-data/environment.md#environment-phases)) are packed but unread:
`cloudFlowType`, `skyMaterialType`, `reflectionType`, and `heightFogConfig.enableVolumetricFog` (the
cloud panorama is static, and PC volumetric fog switches on `volumetricFogConfig.enable` alone).

## environment volumes

a level's initial viewpoint is nudged along its view line until the base volume holds it fully and
no neighbouring level's volume overlaps it.

the viewer blends the chunk, [prefab](../../../../docs/game-data/environment.md#prefab-volumes), and
LevelData dynamic volumes in the package (global, box, sphere, and prism shapes). omitted
([volumes](../packing/environments.md#volumes)): cylinder volumes, moved prefab prism volumes, and
local post `Volume`s (each level uses its global post profile only). a scene without levels has no
environment.

## scene states

the viewer skips any volume whose visibility group condition fails for the selected scene values.

## blending at the camera

implements the [game's blend](../../../../docs/game-data/environment.md#blending-at-the-camera). a
"profile" here is a phase plus post profile, not a Unity `VolumeProfile`.

- **base profile.** starts from every section of the [current level's](streaming.md#levels) base
  phase (including inactive sections) and its post profile. entering another level's cells switches
  the base while preserving active fades. the scene's global volume and level's base volume then
  apply as normal volumes.
- **caching.** active volumes, factors, and a cache key are re-planned only when eye, volume
  settings, condition results, or fades change; sections re-blend and derive a new look only when
  the key changes.
- **order.** volumes sort by ascending priority, then shape kind (global, box, sphere, prism), then
  list order (tie-break among equal priorities is assumed), shared with the extractor's
  [base-environment vote](../packing/environments.md#the-levels-base-environment).
- **time fades.** time-mode factors snap on camera moves > 5 m in a frame.
- **field blending.** factor ≥ 1 copies the section; below 1, fields follow the environment table's
  `schema` ([schema](../packing/environments.md#blend-schema)): lerp, lerp+round, or switch at ½.
  cloud panorama, height-fog flow noise, lens flare, rain, and snow follow the game's special cases.
  divergences: cloud shadow fields lerp/switch by schema instead of crossfading;
  `drawCloudAfterPlanet` switches at ½ instead of blending as a weight.
- **inferred lerps.** where the game's lerp is unknown
  ([blending](../../../../docs/game-data/environment.md#blending-at-the-camera)), directions lerp in
  pitch and shortest-arc yaw (staying unit vectors), integer counts round (`round`), and negative
  `rayleighScatteringScale` resolves against its atmosphere's scale before lerping.

the "volumes at camera" toggle disables positional blending so scene-wide global volumes and the
level's base volume apply at full strength. a pinned phase overrides the volume blend using phases
from the current level's listed volumes ([listing](scene-states.md#the-scene-conditions-panel),
including overlapping neighbours).

## activation

each volume's visibility group requires its `environmentVolume` control alongside its scene states,
so volume checkboxes behave like standard scene controls (picks, "Reset", level listing).
manual-blend volumes (`blend.kind === 'scripted'`) and LevelData dynamic volumes default off because
scripts aren't evaluated; manual-blend volumes apply at full strength when toggled on, while dynamic
volumes blend by their authored time fade. all other volumes default on — including story-state
chunk volumes, which diverges where the game keeps them off
([activation](../../../../docs/game-data/environment.md#activation)).

## weather

rain and snow sections apply wherever their chunk, prefab, or toggled LevelData dynamic volumes
apply (e.g. Marker Stone's lake islet and dam stairs, Marker Stone's quest-driven dam outpost rain,
and Snowy Forest snow).

- **vertical occlusion map**: a 512² `depth32float` top-down orthographic pass renders terrain and
  far-layer shadow casters around the camera (±100 m XZ, 256 m vertical span, snapped to whole
  texels in XZ and 1 m in Y), redrawing only when the snapped box, streamed content, or compiling
  state changes.
- **precipitation**: `WeatherRenderer` draws over the composited HDR scene after transparents:
  4-layer near rain streaks (`SceneEffectRain`), tilted middle/far procedural rain curtains and
  distant scrolling rain waves (`FarRain`, depth-faded and fogged), up to 1024 vertical-occlusion
  projected 6×6 flipbook ground splashes (`RainSplash`), 6-layer falling snow with wind flutter and
  vertical-occlusion ground collision (`SceneEffectSnow`), and up to 30 screen-space camera lens
  raindrops (`ScreenRainDropFX`) with noise distortion, downward wind slide, and vertical-occlusion
  sheltering.

### wetness

mesh and terrain surfaces (including standing water) are wetted in deferred lighting matching the
[game's high-quality wetness](../../../../docs/game-data/environment.md#wetness): one-sided
`enableWetness` blending, vertical occlusion sheltering with 3D Perlin jitter (`PerlinNoise32RGB`),
geometric flatness flooding, biplanar wall runoff streaks (`T_verticalflow_01_M`), and animated 4×4
standing water ripples plus orthogonal wind waves (`T_rainripple_01_M`).
