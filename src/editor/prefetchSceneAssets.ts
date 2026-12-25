import { versionedAssetUrl } from '../core/assetVersions'
import { pinShippedAsset } from '../core/shippedAssets'
import type { SceneJSON } from '../core/types'
import draco from 'draco3dgltf/draco_decoder_gltf.wasm?url'
import { beginAssetLoad, whenBuildingGateOpen } from '../render/assetActivity'
import { CARGO_BOX_TEXTURES, PALLET_TEXTURES, POLYBAG_TEXTURES, PRESENT_PAPERS, PRESENT_RELIEF } from '../render/scene/cargoTextures'
import { prepareBuilding } from '../render/wgpu/load'
import { bundledManifests } from './parts/bundledExamples'

// The warehouse uses its live CPU scene. Part assets can fill the HTTP cache before
// their packages are registered. Track these downloads so the catalog yields to them.
const requested = new Set<string>()

/** `presents`: the scene draws its boxes wrapped (IRenderView.setPresents). */
export function prefetchSceneAssets(scene: SceneJSON, presents = false): void {
  if (typeof fetch === 'undefined') return
  void prepareBuilding(scene).catch((e: unknown) => console.warn('[oip] preparing the building failed', e))
  const ids = new Set<string>()
  for (const part of scene.parts ?? []) {
    const id = (part as { packageId?: string }).packageId
    if (id) ids.add(id)
  }
  if (ids.size === 0) return

  // Manifests, not registered packages: the registry is populated by loadBundledExamples in App's
  // viewport effect, which is exactly the mount we are trying to get ahead of. The manifests are
  // static bundled data (no network, no package build), so they are readable at boot.
  // A manifest names its source files (/models/AGV.glb), but a project's copy of a built-in loads the baked bytes
  // under /part-assets/<sha256> (pinShippedAsset, the same mapping sim/buildPackage.ts applies), so warm that url.
  // Warming the source path instead downloads ~1 MB that nothing reads, counted as the scene's own. That holds the
  // assets-quiet signal open until its cap on a slow host and lets the catalog warm start underneath it.
  const urls: string[] = []
  for (const manifest of bundledManifests()) {
    if (!ids.has(manifest.id)) continue
    for (const asset of manifest.assets ?? []) {
      const url = pinShippedAsset(asset).url
      if (!url || requested.has(url)) continue
      requested.add(url)
      urls.push(url)
    }
  }

  // Instanced cargo uses shared textures outside the part manifests.
  const CARGO_ASSETS: Record<string, readonly string[]> = {
    'oip.box': presents ? [...PRESENT_PAPERS, ...Object.values(PRESENT_RELIEF)] : Object.values(CARGO_BOX_TEXTURES),
    'oip.polybag': Object.values(POLYBAG_TEXTURES),
    'oip.pallet': Object.values(PALLET_TEXTURES),
  }
  for (const [id, cargoUrls] of Object.entries(CARGO_ASSETS)) {
    if (!ids.has(id)) continue
    for (const url of cargoUrls) {
      if (requested.has(url)) continue
      requested.add(url)
      urls.push(url)
    }
  }

  if (urls.length === 0) return

  // The Draco decoder is another serial hop: in prod every rig GLB is Draco-compressed, and the
  // decoder (~190 KB wasm + wrapper) is fetched only on the first compressed parse - measured at
  // 13.0 -> 15.9 s on a throttled load, i.e. entirely after the cover, delaying the robot/AGV
  // geometry it gates. Kick it here so it overlaps the asset downloads instead of following them.
  // Cheap no-op in dev (nothing is compressed, so it just warms a localhost fetch).
  if (urls.some((u) => u.endsWith('.glb'))) urls.unshift(draco)

  // Behind the same building-first gate the real loads use, so the environment still loads first.
  void whenBuildingGateOpen()
    .then(() => runPool(urls, PREFETCH_CONCURRENCY))
    .catch((e: unknown) => console.warn('[oip] prefetching scene assets failed', e))
}

// Limit speculative downloads to two. Filling all six HTTP/1.1 connections
// can delay the renderer modules behind assets that the editor may never use.
const PREFETCH_CONCURRENCY = 2

/** fetch `urls` at most `limit` at a time, warming the HTTP cache and nothing else */
function runPool(urls: readonly string[], limit: number): void {
  let next = 0
  const pump = (): void => {
    if (next >= urls.length) return
    const url = urls[next++]!
    const settled = beginAssetLoad()
    const done = (): void => {
      settled()
      pump()
    }
    // priority:'low' on top of the cap, so within our two slots the browser still ranks real
    // requests first. Unknown-key options are ignored where unsupported.
    // drain the body so the cache entry completes; the buffer is dropped immediately
    void fetch(versionedAssetUrl(url), { credentials: 'same-origin', priority: 'low' } as RequestInit)
      .then((res) => res.arrayBuffer())
      .then(done, done)
  }
  for (let i = 0; i < limit; i++) pump()
}
