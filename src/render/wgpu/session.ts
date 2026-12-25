import { GROUND_SIZE, type SceneJSON } from '../../core/types'
import type { RenderStats } from '../api'
import { ambientOcclusion, createAdaptiveQuality, reflectFloor, renderQuality, sceneSamples, shadowMapSize } from '../quality'
import { gpuErrorReport } from '../gpuErrorWatch'
import { setLoadStage, signalScenePainted } from '../renderReady'
import { Arrows } from '../scene/arrows'
import { moduleFor, nativeViewport } from './load'
import type { Assets } from '../scene/assets'
import { fabricTime } from '../scene/fabric'
import { Factory } from '../scene/factory'
import { Feeds } from '../scene/feeds'
import type { Target } from '../scene/piece'
import { sunlight } from '../scene/projection'
import { Queries } from '../scene/queries'
import { Selection } from '../scene/selection'
import { SceneTable } from '../scene/table'
import { Warehouse } from '../scene/warehouse'
import { installThumbnails } from '../thumbnails'
import { CatalogImages } from './thumbnails'
import { HitchCounter } from '../viewport/frameHitch'
import { FrameMeter } from '../viewport/frameMeter'
import { Annotations } from './annotations'
import { Atlas } from './atlas'
import type { Viewer as WebViewer } from '../../../engine/renderer/web/oip_renderer.js'
import type { NativeViewer } from './native'
import { Navigation } from './navigation'
import { Walk, type HeadMotion } from './walk'
import type { Headset } from './headset'

export interface ViewCallbacks {
  onFrame(dt: number): void
  presenting(): boolean
  onError(error: unknown): void
}

type Backend = RenderStats['backend']
type Viewer = WebViewer | NativeViewer

const noAnchor = { rows: new Uint32Array(0), count: 0 }
const origin: readonly [number, number, number] = [0, 0, 0]

// Buildings can decode and fill the live table while the device is still loading.
export class ViewScene {
  readonly table = new SceneTable<Target>(sceneSamples, true)
  readonly opening = this.table.opening()
  readonly atlas: Atlas
  readonly warehouse: Warehouse
  wake?: () => void

  constructor(readonly assets: Assets) {
    const wake = () => this.wake?.()
    this.atlas = new Atlas(assets.signal, wake, nativeViewport())
    this.table.textures = this.atlas.pages
    this.warehouse = new Warehouse(this.table, assets, this.atlas, wake)
  }
}

export async function createSession(container: HTMLElement, callbacks: ViewCallbacks, signal: AbortSignal, scene: ViewScene, backend: Backend, immersive = false) {
  const [Viewer, headset] = await Promise.all([moduleFor(backend), immersive ? import('./headset') : undefined])
  if (signal.aborted) return null
  const canvas = document.createElement('canvas')
  canvas.dataset.renderer = 'wgpu'
  canvas.style.cssText = 'display:block;width:100%;height:100%;touch-action:none'
  const ratio = Math.min(devicePixelRatio, renderQuality.pixelRatioCap)
  canvas.width = Math.max(1, Math.round(container.clientWidth * ratio))
  canvas.height = Math.max(1, Math.round(container.clientHeight * ratio))
  const reflections = reflectFloor(renderQuality)
  const ao = backend !== 'WebGL' && ambientOcclusion(renderQuality)
  const start = (bytes: Uint8Array) => Viewer.create(canvas, bytes, undefined, undefined, shadowMapSize, reflections, ao)
  const viewer = await start(scene.opening)
  if (signal.aborted) { viewer.free(); return null }
  if (backend === 'WebGPU') {
    ;(globalThis as Record<string, unknown>).__oipGpuErrors = gpuErrorReport()
  }
  container.appendChild(canvas)
  try {
    const session = new Session(canvas, container, callbacks, scene, viewer, backend, start, headset?.Headset)
    if (backend === 'Native') document.documentElement.dataset.nativeViewport = ''
    return session
  } catch (error) {
    canvas.remove()
    viewer.free()
    throw error
  }
}

/** Own one device and one swap chain for the lifetime of the editor, including project switches. */
export class Session {
  private readonly table: SceneTable<Target>
  readonly factory: Factory
  readonly warehouse: Warehouse
  readonly atlas: Atlas
  readonly queries: Queries
  readonly feeds: Pick<Feeds, 'sync' | 'list' | 'capture' | 'lens' | 'send'>
  readonly navigation: Navigation
  readonly tools: Annotations
  readonly walk: Walk
  readonly headset?: Headset
  readonly arrows: Arrows
  readonly selection: Selection
  private readonly removeThumbnails: () => void
  private readonly observer: ResizeObserver
  private readonly layoutObserver?: MutationObserver
  private readonly meter: FrameMeter
  private readonly hitch = new HitchCounter()
  private readonly waiting = new Set<() => void>()
  private raf = 0
  private last: number | null = null
  private frames = 0
  private submittedFrames = 0
  private skippedFrames = 0
  private measured = 0
  private statsPolledAt = -Infinity
  private cpu = 0
  private total = 0
  private measuring = false
  private triangles?: number
  private painted = false
  private closed = false
  private resized = true
  private lastDpr = typeof devicePixelRatio === 'number' ? devicePixelRatio : 1
  private wasResizing = false
  private deferredNative = false
  private deferredScheduled = false
  private pixelRatio = Math.min(devicePixelRatio, renderQuality.pixelRatioCap)
  private readonly adaptive = createAdaptiveQuality({ ...renderQuality, pixelRatioCap: this.pixelRatio }, ratio => {
    this.pixelRatio = ratio
    this.resized = true
  })
  private motionTime = 0
  private light = ''
  private changed = true
  private grid = false
  private recovering = false
  private contextLost = false
  private released = false
  private retried = false

  constructor(
    readonly canvas: HTMLCanvasElement, container: HTMLElement, private callbacks: ViewCallbacks,
    scene: ViewScene, private viewer: Viewer, private backend: Backend,
    private start: (bytes: Uint8Array) => Promise<Viewer>,
    Immersive?: typeof Headset,
  ) {
    const { table, assets, atlas, warehouse } = scene
    this.meter = new FrameMeter(backend === 'Native' ? window.__oipNative : undefined)
    const wake = () => { this.changed = true }
    scene.wake = wake
    this.table = table
    this.atlas = atlas
    this.warehouse = warehouse
    if ('drag_poses' in viewer) table.enableDragPoses()
    this.factory = new Factory(table, assets, atlas, wake)
    this.arrows = new Arrows(this.factory, table)
    this.selection = new Selection(this.factory, this.warehouse, table)
    this.queries = new Queries(this.factory, table, () => this.navigation.camera, (...args) => {
      if (this.released) return new Float32Array()
      this.flushRows()
      return this.viewer.ray(...args)
    }, 'rays' in viewer ? data => {
      if (this.released || !('rays' in this.viewer)) return
      this.flushRows()
      return this.viewer.rays(data)
    } : undefined)
    this.feeds = new Feeds(this.factory, async (matrix, w, h) => {
      if (this.released) await this.reveal()
      if (this.closed || this.released || !('capture' in this.viewer)) throw Error('Camera unavailable')
      this.flush()
      return this.viewer.capture(matrix, w, h)
    }, async (matrix, w, h, far, noise, seed) => {
      if (this.released) await this.reveal()
      if (this.closed || this.released || !('capture_depth' in this.viewer)) throw Error('Camera unavailable')
      this.flush()
      return this.viewer.capture_depth(matrix, w, h, far, noise, seed)
    }, async (matrix, w, h, to, depth) => {
      if (this.released) await this.reveal()
      if (this.closed || this.released || !('send_picture' in this.viewer)) throw Error('Camera unavailable')
      this.flush()
      return this.viewer.send_picture(matrix, w, h, to, depth)
    })
    this.navigation = new Navigation(canvas, this.queries, wake, v => this.tools.flySpeed(v))
    this.tools = new Annotations(container, this.navigation, this.factory, table, callbacks.presenting)
    this.walk = new Walk(canvas, this.navigation, this.queries, this.factory, table)
    if (Immersive) {
      this.headset = new Immersive(canvas, this.navigation, this.walk, table, {
        suspend: () => { cancelAnimationFrame(this.raf); this.last = null },
        resume: () => {
          this.resized = true
          this.last = null
          this.tools.invalidate()
          if (!this.closed && !this.contextLost && !this.recovering) this.raf = requestAnimationFrame(this.loop)
        },
        tick: this.loop,
      })
    }
    this.observer = new ResizeObserver(() => { this.resized = true })
    this.observer.observe(container)
    if (backend === 'Native') {
      const parent = container.parentElement
      if (parent) {
        this.observer.observe(parent)
        for (const child of parent.children) {
          if (child !== container) this.observer.observe(child)
        }
        if (typeof MutationObserver !== 'undefined') {
          this.layoutObserver = new MutationObserver(records => {
            this.resized = true
            for (const record of records) {
              for (const node of record.addedNodes) {
                if (node instanceof Element && node !== container) this.observer.observe(node)
              }
            }
          })
          this.layoutObserver.observe(parent, { childList: true, attributes: true, attributeFilter: ['style', 'class'] })
          this.layoutObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-resizing'] })
        }
      }
      window.addEventListener('resize', this.onWindowResize)
    }
    canvas.addEventListener('webglcontextlost', this.onLost)
    canvas.addEventListener('webglcontextrestored', this.onRestore)
    this.removeThumbnails = installThumbnails(new CatalogImages(table,
      () => !this.released && 'preview' in this.viewer ? this.viewer : undefined, this.factory.templates, this.atlas))
    this.raf = requestAnimationFrame(this.loop)
  }

  prepareSurface(x: number, y: number) {
    if (this.closed || this.released || this.factory.frame || !('prepareRay' in this.viewer)) return
    const ray = this.navigation.camera.ray(x, y)
    this.flushRows()
    return this.viewer.prepareRay(...ray.origin, ...ray.direction)
  }

  sync(scene: SceneJSON, load = false) {
    const delta = this.factory.sync(scene, load)
    this.warehouse.sync(scene, this.factory.hidden)
    this.feeds.sync(delta.changed.keys())
    this.arrows.sync(delta.changed.keys())
    this.lighting()
    this.tools.invalidate()
  }
  private lighting() {
    const building = this.warehouse.building
    const { lengthSections, widthSections, brightness, backgroundColor } = building.params
    const [x, y, z] = building.position
    const signature = [x, y, z, lengthSections, widthSections, brightness, backgroundColor].join('/')
    if (!this.released && signature !== this.light) {
      this.light = signature
      this.viewer.set_environment(brightness ?? 1, Number.parseInt((backgroundColor ?? '#9fb1c4').slice(1), 16))
      this.viewer.sunlight(sunlight([x, y + 1, z], Math.max(12, Math.hypot(lengthSections, widthSections) * 5)))
    }
  }
  refresh(id: string) {
    this.factory.refreshPackage(id)
    const ids = [...this.factory.machines].filter(([, m]) => m.pkg.id === id).map(([id]) => id)
    this.feeds.sync(ids)
    this.arrows.sync(ids)
    this.tools.grip.clear()
    this.tools.invalidate()
  }

  setGrid(visible: boolean) {
    this.grid = visible
    if (!this.released) this.viewer.set_grid(visible ? 1 : 0, GROUND_SIZE)
  }
  private readonly onWindowResize = () => { this.resized = true }

  private readonly onLost = (event: Event) => {
    event.preventDefault()
    this.contextLost = true
    this.deferredNative = false
    this.deferredScheduled = false
    this.headset?.exit()
    cancelAnimationFrame(this.raf)
    // WebGL rejects deletion of old handles once the restored context is active.
    if (!this.released) this.viewer.free()
    this.released = true
  }
  private readonly onRestore = () => {
    this.contextLost = false
    void this.recover()
  }
  private async recover() {
    if (this.closed || this.recovering || this.contextLost) return
    this.recovering = true
    this.deferredNative = false
    this.deferredScheduled = false
    try {
      // Upload the latest state after device creation, including any edits made while waiting.
      const fresh = new SceneTable<Target>(sceneSamples, true)
      const next = await this.start(fresh.opening())
      if (this.closed) { next.free(); return }
      if (!this.released) this.viewer.free()
      this.viewer = next
      this.motionTime = 0
      this.released = false
      this.atlas.restore()
      this.table.releaseUnused()
      this.tools.invalidate()
      this.light = ''
      this.lighting()
      this.setGrid(this.grid)
      this.resized = true
      this.last = null
      this.retried = true
      if (!this.headset?.presenting) this.raf = requestAnimationFrame(this.loop)
    } catch (error) {
      if (!this.closed) this.fail(error)
    } finally {
      this.recovering = false
    }
  }
  private fail(error: unknown) {
    this.callbacks.onError(error)
    signalScenePainted()
    for (const resolve of this.waiting) resolve()
    this.waiting.clear()
  }

  // A query needs current geometry and pose rows. Highlights and fabric
  // time are display state and can wait for the next submitted image.
  private flushRows(deferMotion = false) {
    this.atlas.flush(this.viewer)
    if (!deferMotion) this.table.flush(this.viewer)
  }

  private flush(deferMotion = false) {
    const time = fabricTime(this.factory.frame?.simTime ?? 0)
    if (!deferMotion && time !== this.motionTime) {
      this.viewer.set_motion_time(time)
      this.motionTime = time
    }
    this.flushRows(deferMotion)
    this.selection.flush(this.viewer)
  }

  private resize() {
    const last = this.navigation.camera.rect
    this.navigation.layout()
    const rect = this.navigation.camera.rect
    const grows = rect.left < last.left || rect.top < last.top || rect.left + rect.width > last.left + last.width ||
      rect.top + rect.height > last.top + last.height
    // The page paints this layout next. The native scene is not part of that picture and has to be there first.
    if (grows && this.painted && 'spread' in this.viewer) this.viewer.spread()
    const ratio = Math.min(devicePixelRatio, this.adaptive.enabled ? this.pixelRatio : renderQuality.pixelRatioCap)
    this.pixelRatio = ratio
    // Match the two rounded physical edges. Rounding only the span can
    // force DirectComposition to filter a whole image for a one-pixel gap.
    const exact = this.backend === 'Native' && ratio === devicePixelRatio
    const width = Math.max(1, exact ? Math.round((rect.left + rect.width) * ratio) - Math.round(rect.left * ratio) : Math.round(rect.width * ratio))
    const height = Math.max(1, exact ? Math.round((rect.top + rect.height) * ratio) - Math.round(rect.top * ratio) : Math.round(rect.height * ratio))
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width
      this.canvas.height = height
    }
    if ('busy' in this.viewer) this.viewer.resize(width, height, rect, 'resizing' in document.documentElement.dataset)
    else this.viewer.resize(width, height)
    this.resized = false
  }

  private measure() {
    if (this.measuring || this.measured === this.submittedFrames || (this.frames & 15) !== 0) return
    if (this.backend === 'Native' && !window.__oipNative?.bench && performance.now() - this.statsPolledAt > 2500) return
    const viewer = this.viewer
    const frame = this.submittedFrames
    this.measured = frame
    this.measuring = true
    void viewer.frame_stats().then((results: Float64Array) => {
      if (this.closed || this.viewer !== viewer) return
      this.triangles = results[0]
      // Native timestamps include autonomous draws between editor submissions.
      if ('presentedFrames' in viewer) this.meter.gpu.collectBatch(results)
      else this.meter.gpu.collect(frame, results)
    }).catch(() => { /* some adapters lose timestamp support under load */ })
      .finally(() => { this.measuring = false })
  }

  stats(): RenderStats {
    this.statsPolledAt = performance.now()
    const gpu = this.meter.gpu
    const { triangles, draws, meshes } = this.table.stats
    const live = !this.closed && !this.released
    return {
      drawPath: 'wgpu', backend: this.backend, frames: this.frames, submittedFrames: this.submittedFrames,
      presentedFrames: 'presentedFrames' in this.viewer ? this.viewer.presentedFrames : undefined,
      skippedFrames: this.skippedFrames,
      drawCalls: live ? this.viewer.draw_calls() : 0, sceneDraws: draws,
      triangles: this.triangles ?? triangles, textures: this.atlas.size, geometries: meshes,
      pixelRatio: this.pixelRatio,
      gpuBufferBytes: live ? this.viewer.buffer_bytes() : 0,
      gpuTextureBytes: live ? this.viewer.texture_bytes() : 0,
      cpuMs: this.cpu, cpuTotalMs: this.total, missedFrames: this.hitch.missed,
      gpuMs: gpu.frames ? gpu.ema : null, gpuTotalMs: gpu.frames ? gpu.totalMs : null,
      gpuFrames: gpu.frames, refreshMs: this.meter.refreshMs,
      matrixLiveParts: this.factory.motion.last,
    }
  }

  reveal() {
    if (!this.released && !this.factory.pending && !this.warehouse.loading && !this.atlas.busy) return Promise.resolve()
    return new Promise<void>(resolve => this.waiting.add(resolve))
  }

  resetClock() { this.last = null }

  private readonly revealFrame = () => {
    if (this.closed) return
    if (!this.painted) {
      this.painted = true
      setLoadStage('shaders')
      signalScenePainted()
    }
    for (const resolve of this.waiting) resolve()
    this.waiting.clear()
  }

  // The native reader stops at a stream boundary. Send the new row bindings
  // as soon as they arrive so it can meet the next deadline without waiting
  // for another editor tick. Camera updates stay on the normal loop; refresh
  // any dirty gizmo overlay here so the new baseline and gizmo stay in step.
  handoffMotion() {
    const { viewer, factory, navigation } = this
    if (!('needsHandoff' in viewer) || !factory.frame || factory.hasHandPose || navigation.followed ||
      this.closed || this.recovering || this.contextLost || this.resized || !this.painted ||
      !viewer.needsHandoff(factory.frame, navigation.camera.matrix)) return
    const start = performance.now()
    try {
      viewer.beginMotion(factory.frame, this.table)
      this.flush()
      this.tools.draw(viewer, start)
      this.syncNativeAnchors(viewer)
      this.submitNative(viewer)
    } catch (error) {
      if (viewer.device_lost() && !this.retried) void this.recover()
      else this.fail(error)
    }
    this.total += performance.now() - start
  }

  private syncNativeAnchors(viewer: NativeViewer) {
    const frame = this.factory.hasHandPose ? undefined : this.factory.frame
    // The host moves the camera with the followed rows between editor frames.
    const followed = frame && this.navigation.followed
    const anchor = followed ? this.queries.followRows(followed) : noAnchor
    viewer.anchor(anchor.rows, anchor.count)
    viewer.films(frame ? this.factory.cargo.filmRows() : noAnchor.rows)
    // The host shifts the transform gizmo with its tracked cargo rows between editor frames.
    const gizmo = frame ? this.tools.transform.state : null
    const [start, end] = this.tools.transformRange
    const tracked = gizmo?.trackIds && start < end ? this.queries.followRows(gizmo.trackIds) : noAnchor
    viewer.gizmo(start, end, gizmo?.center ?? origin, tracked.rows, tracked.count)
  }

  private submitNative(viewer: NativeViewer) {
    const frame = this.factory.hasHandPose ? undefined : this.factory.frame
    viewer.follow(frame, !!frame && this.table.bodies.boundTo(frame),
      this.table.links.boundLinks, this.table)
    if (viewer.draw(this.navigation.camera.matrix, true, true)) this.submittedFrames++
  }

  private renderNative(viewer: NativeViewer, now: number) {
    const defer = viewer.beginMotion(
      this.factory.hasHandPose ? undefined : this.factory.frame, this.table)
    this.flush(defer)
    this.tools.draw(viewer, now)
    this.syncNativeAnchors(viewer)
    // A camera change, selection or overlay still needs a complete draw.
    if (defer && !viewer.canRetain(this.navigation.camera.matrix)) this.flush()
    this.submitNative(viewer)
  }

  // Dispatch the latest skipped camera/edit frame as soon as the in-flight
  // native present finishes so slightly long frames do not quantize to half rate.
  private readonly flushDeferredNative = () => {
    this.deferredScheduled = false
    if (!this.deferredNative || this.closed || this.contextLost || this.recovering || this.released) return
    if (!('follow' in this.viewer) || this.viewer.busy) return
    this.deferredNative = false
    const start = performance.now()
    try {
      this.renderNative(this.viewer, start)
    } catch (error) {
      if (this.contextLost) return
      if (this.viewer.device_lost() && !this.retried) void this.recover()
      else this.fail(error)
      return
    }
    this.total += performance.now() - start
    if ((!this.painted || this.waiting.size) && !this.factory.pending && !this.warehouse.loading && !this.atlas.busy) {
      this.viewer.afterPresent(this.revealFrame)
    }
  }

  private readonly loop = (now: number, head?: HeadMotion) => {
    if (this.closed || this.contextLost || this.recovering) return
    if (this.viewer.device_lost() && !this.retried) {
      void this.recover()
      return
    }
    const start = performance.now()
    const elapsed = this.last === null ? 1 / 60 : Math.max(0, (now - this.last) / 1000)
    if (this.last !== null) {
      this.meter.sampleInterval(elapsed * 1000)
      this.hitch.push(elapsed)
    }
    this.last = now
    const dt = Math.min(0.1, elapsed)
    if (!head) {
      if (this.adaptive.enabled && this.painted) this.adaptive.tick(dt)
      const dpr = devicePixelRatio
      const resizing = this.backend === 'Native' && 'resizing' in document.documentElement.dataset
      if (this.resized || dpr !== this.lastDpr || resizing !== this.wasResizing) {
        this.lastDpr = dpr
        this.wasResizing = resizing
        this.resize()
      }
    }
    this.callbacks.onFrame(dt)
    if (this.closed) return
    this.factory.relax(dt)
    this.navigation.tick(dt, !!head || !!this.headset?.presenting)
    this.walk.tick(dt, head)
    const p = this.navigation.camera
    this.warehouse.update(p.eye, p.forward, p.ortho, dt, this.navigation.pilot)
    this.tools.grip.preview()
    // Keep edits in the scene table until Rust accepts another frame. Navigation
    // and input continue at the display rate, so only the latest camera is sent.
    const busy = 'busy' in this.viewer && this.viewer.busy
    if (busy && (this.changed || ('canRetain' in this.viewer && !this.viewer.canRetain(p.matrix)))) {
      this.skippedFrames++
      this.deferredNative = true
      if (!this.deferredScheduled && 'afterPresent' in this.viewer) {
        this.deferredScheduled = true
        this.viewer.afterPresent(this.flushDeferredNative)
      }
    }
    try {
      if (this.changed && (this.tools.robot.id || this.tools.grip.area)) this.tools.invalidate()
      if (head) this.headset?.updateLaser()
      if (!busy) {
        this.deferredNative = false
        if ('follow' in this.viewer) {
          this.renderNative(this.viewer, now)
        } else {
          this.flush(false)
          this.tools.draw(this.viewer, now)
          if (head && 'draw_eyes' in this.viewer) {
            this.headset?.draw(this.viewer)
            this.submittedFrames++
          } else if (this.viewer.draw(p.matrix, true, true)) this.submittedFrames++
        }
      }
    } catch (error) {
      if (this.contextLost) return
      if (this.viewer.device_lost() && !this.retried) void this.recover()
      else this.fail(error)
      return
    }
    this.retried = false
    this.changed = false
    this.factory.motion.finishFrame()
    this.frames++
    const ms = performance.now() - start
    this.total += ms
    this.cpu += this.cpu ? (ms - this.cpu) * 0.1 : ms
    this.measure()
    if (!busy && (!this.painted || this.waiting.size) && !this.factory.pending && !this.warehouse.loading && !this.atlas.busy) {
      if ('afterPresent' in this.viewer) this.viewer.afterPresent(this.revealFrame)
      else this.revealFrame()
    }
    if (!head && !this.headset?.presenting) this.raf = requestAnimationFrame(this.loop)
  }

  dispose() {
    if (this.closed) return
    this.closed = true
    this.deferredNative = false
    this.deferredScheduled = false
    if (this.backend === 'Native') {
      delete document.documentElement.dataset.nativeViewport
      window.removeEventListener('resize', this.onWindowResize)
    }
    cancelAnimationFrame(this.raf)
    this.removeThumbnails()
    this.observer.disconnect()
    this.layoutObserver?.disconnect()
    this.canvas.removeEventListener('webglcontextlost', this.onLost)
    this.canvas.removeEventListener('webglcontextrestored', this.onRestore)
    this.headset?.dispose()
    this.walk.exit()
    this.tools.dispose()
    this.navigation.dispose()
    this.warehouse.dispose()
    this.factory.dispose()
    if (!this.released) this.viewer.free()
    this.canvas.remove()
    for (const resolve of this.waiting) resolve()
    this.waiting.clear()
  }
}
