// The Vision Cameras of a running scene. Each camera with a vision tag named takes a picture as often as its frame
// rate says, in simulated time. The picture is read in a worker, and what it shows goes to the run as an input
// (sim/protocol.ts `cameraResult`), so a replay repeats the readings without drawing a picture.
//
// A camera has one picture in flight. When the view or the reader is slower than the frame rate, pictures are skipped.

import { memoizeByParticipants } from '../../core/memoParts'
import { applySensor, cameraId, mirrorPicture } from '../../core/parts/partCamera'
import { getPackage } from '../../core/parts/partRegistry'
import type { PartInstance, SdkPart } from '../../core/types'
import { MAX_READS, type CameraResult } from '../../core/vision/cameraResult'
import { mirroredLens } from '../../core/vision/lens'
import { ReadTracker } from '../../core/vision/readTracker'
import type { CameraFeeds } from '../../render/api'
import { workerReader, type PictureReader, type ReadPicture } from './visionReader'

// The camera's tags by what they need a picture for (engine/script/src/controllers.rs `camera`).
const CODE_TAGS = ['readTag', 'labelTag', 'codeTag', 'countTag', 'boxLabelTag', 'pictureTag', 'ageTag']
const BOX_TAGS = ['boxTag', 'boxCountTag', 'boxLabelTag', 'boxXTag', 'boxYTag', 'boxAngleTag', 'boxLengthTag', 'boxWidthTag', 'boxHeightTag']
/** the belt height of a camera without the setting (examples/parts/vision-camera) */
const DEFAULT_SURFACE = 0.8

export interface VisionCamera {
  partId: string
  /** the feed's id */
  id: string
  /** does a tag need the labels, or the boxes? */
  codes: boolean
  boxes: boolean
  /** the belt's height in the world (m) */
  surface: number
}

/** The link that has the part's camera, or null. A part reports for one camera, its first. */
function cameraLink(part: PartInstance | undefined): string | null {
  const rig = part?.type === 'part' ? getPackage(part.packageId)?.geometry : undefined
  return rig?.kind === 'rig' ? rig.links.find((l) => l.camera)?.name ?? null : null
}

function visionCamera(part: SdkPart, link: string): VisionCamera {
  const named = (tags: readonly string[]) => tags.some((k) => typeof part.params[k] === 'string' && part.params[k].trim() !== '')
  const height = part.params['surfaceHeight']
  return {
    partId: part.id, id: cameraId(part.id, link), codes: named(CODE_TAGS), boxes: named(BOX_TAGS),
    surface: part.position[1] + (typeof height === 'number' ? height : DEFAULT_SURFACE),
  }
}

/** The parts of the scene that have a camera. */
export const visionCameras = memoizeByParticipants((p) => cameraLink(p) !== null, (parts) => parts.flatMap((p) => {
  const link = cameraLink(p)
  return link === null ? [] : [visionCamera(p as SdkPart, link)]
}))

/** Does the camera set a tag? */
export const isRead = (camera: VisionCamera): boolean => camera.codes || camera.boxes

export interface VisionDeps {
  feeds(): Pick<CameraFeeds, 'list' | 'capture'>
  parts(): readonly PartInstance[]
  send(partId: string, result: CameraResult): void
}

/** A picture that was read, for the camera window. */
export interface Sight extends ReadPicture {
  /** simulated seconds when it was taken */
  time: number
  surface: number
  /** of the run that the picture was taken for: how many labels were read so far, the last one, and how the labels in
   *  view move over the belt (m/s) */
  run?: { reads: number; last: string; motion: { x: number; y: number } }
}
/** What the camera window shows: a picture with its readings, or why there is none. */
export type Shown = Sight | { error: string }

interface Eye {
  due: number
  busy: boolean
  reads: number
  last: string
  readonly tracker: ReadTracker
}

export class VisionSession {
  private eyes = new Map<string, Eye>()
  private run = 0
  private time = 0
  private reader: PictureReader | null = null
  private readonly watchers = new Set<{ partId: string; show: (shown: Shown) => void }>()

  constructor(private readonly deps: VisionDeps, private readonly makeReader: () => PictureReader = workerReader) {}

  /** The view shows the run numbered `run` at `time` simulated seconds. */
  frame(run: number, time: number): void {
    // Another run, or this one taken back in time: what was in view then says nothing now.
    if (run !== this.run || time < this.time) this.eyes = new Map()
    this.run = run
    this.time = time
    for (const camera of visionCameras(this.deps.parts())) if (isRead(camera) || this.isWatched(camera)) this.due(camera, time, isRead(camera), true)
  }

  /** Take a picture to look at only, while the simulation is stopped or paused. False when none could be taken now. */
  look(partId: string): boolean {
    const camera = visionCameras(this.deps.parts()).find((c) => c.partId === partId)
    return camera !== undefined && this.due(camera, this.time, false, false)
  }

  /** Show what a camera sees until the returned function is called. A watched camera looks for labels and boxes, also
   *  when no tag needs them. */
  watch(partId: string, show: (shown: Shown) => void): () => void {
    const mine = { partId, show }
    this.watchers.add(mine)
    return () => void this.watchers.delete(mine)
  }

  private isWatched({ partId }: VisionCamera): boolean {
    for (const w of this.watchers) if (w.partId === partId) return true
    return false
  }

  dispose(): void {
    this.eyes = new Map()
    this.watchers.clear()
    this.reader?.close()
    this.reader = null
  }

  private due(camera: VisionCamera, time: number, send: boolean, paced: boolean): boolean {
    let eye = this.eyes.get(camera.id)
    if (!eye) this.eyes.set(camera.id, (eye = { due: 0, busy: false, reads: 0, last: '', tracker: new ReadTracker() }))
    if (eye.busy || (paced && time < eye.due - 1e-6)) return false
    const fps = this.deps.feeds().list().find((c) => c.id === camera.id)?.fps
    if (fps === undefined) return false // the view has not built the part yet
    // Keep to the rate on average, but do not catch up on pictures that were missed.
    if (paced) eye.due = eye.due + 1 / fps > time ? eye.due + 1 / fps : time + 1 / fps
    eye.busy = true
    void this.take(camera, eye, time, send)
    return true
  }

  private async take(camera: VisionCamera, eye: Eye, time: number, send: boolean): Promise<void> {
    const show = (shown: Shown) => {
      for (const w of this.watchers) if (w.partId === camera.partId) w.show(shown)
    }
    const watched = this.isWatched(camera)
    try {
      const feeds = this.deps.feeds()
      const depthOnly = feeds.list().find((c) => c.id === camera.id)?.depth === true
      // Both are asked for at once, so they show the same moment.
      const [colour, depth] = await Promise.all([
        (camera.codes || watched) && !depthOnly ? feeds.capture(camera.id, false) : null,
        camera.boxes || watched || depthOnly ? feeds.capture(camera.id, true) : null,
      ])
      const taken = colour ?? depth
      if (!taken || this.eyes.get(camera.id) !== eye) return
      // The reader sees what the sensor makes of the light, as a program outside the app does (links/liveCameras.ts).
      const { width, height, sensor } = taken.camera
      if (colour && 'rgba' in colour) applySensor(colour.rgba, width, height, sensor)
      if (depth && 'mm' in depth) mirrorPicture(depth.mm, width, height, sensor)
      this.reader ??= this.makeReader()
      const picture = await this.reader.read({
        lens: mirroredLens(taken.lens, sensor), surface: camera.surface,
        ...(colour && 'rgba' in colour ? { rgba: colour.rgba } : {}),
        ...(depth && 'mm' in depth ? { mm: depth.mm } : {}),
      })
      if (this.eyes.get(camera.id) !== eye) return
      if (send) {
        const reads = camera.codes ? eye.tracker.see(picture.reading.codes, time).slice(0, MAX_READS) : []
        eye.reads += reads.length
        eye.last = reads.at(-1) ?? eye.last
        this.deps.send(camera.partId, resultOf(picture, camera, reads, time))
      }
      show({ ...picture, time, surface: camera.surface, ...(send ? { run: { reads: eye.reads, last: eye.last, motion: eye.tracker.motion } } : {}) })
    } catch (err) {
      // The view can lose its device, or a picture can be larger than it takes. The next picture tries again.
      if (this.eyes.get(camera.id) === eye) show({ error: err instanceof Error ? err.message : String(err) })
    } finally {
      eye.busy = false
    }
  }
}

function resultOf({ reading }: ReadPicture, camera: VisionCamera, reads: string[], taken: number): CameraResult {
  const nearest = reading.boxes?.[0]
  let box: CameraResult['box']
  if (nearest) {
    const { corners: _corners, ...seen } = nearest
    box = seen
  }
  return {
    taken, ...(reads.length ? { reads } : {}),
    ...(camera.boxes && reading.boxes ? { boxes: reading.boxes.length, ...(box ? { box } : {}) } : {}),
  }
}
