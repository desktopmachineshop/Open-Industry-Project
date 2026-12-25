// What the scene's Vision Cameras see, in the viewport: a window with the live picture, and in the scene the area each
// camera looks at with the boxes it found. The same colours mean the same thing in both.

import { useEffect, useMemo, useRef, useState } from 'react'
import { defineMessages, t } from '../../core/i18n'
import { partDisplayName } from '../../core/parts/partDisplayName'
import type { Vec3 } from '../../core/rig/rigPose'
import { atHeight, beltAxes } from '../../core/vision/lens'
import { modulePixels } from '../../core/vision/picture'
import type { IRenderView } from '../../render/api'
import type { EditorController } from '../controller'
import type { EditorState, EditorStore } from '../store/store'
import { isRead, visionCameras, type Shown, type Sight, type VisionCamera } from '../vision/visionSession'
import '../styles/camera-views.css'

const M = defineMessages('cameraViews', {
  title: 'Camera view',
  choose: 'Camera',
  close: 'Close. View > Show Camera Views opens it again.',
  waiting: 'Waiting for a picture',
  failed: 'No picture: {error}',
  small: '{text}: too small to read every time',
  pixels: 'One module of the code covers {pixels} pixels. About 3 are needed.',
  noCodes: 'No label in view',
  boxes: { one: '{count} box in view', other: '{count} boxes in view' },
  reads: { one: '{count} label read. Last: {last}', other: '{count} labels read. Last: {last}' },
  untagged: 'No tag is named, so the PLC does not see this. Name one under Codes or Boxes in the Inspector.',
  noReader: 'This scene has a JavaScript part, so the camera cannot set its tags. Convert the part to OIP Script.',
})

/** ms between looks at whether a stopped scene changed */
const IDLE_MS = 500
/** ms between pictures of a stopped scene that did not change: a model or a label may have finished loading */
const STILL_MS = 3000
/** the least size of a module that is read in every picture, measured on the app's own labels */
const GOOD_MODULE_PX = 3
/** labels listed under the picture */
const LISTED = 4

interface Props {
  store: EditorStore
  state: EditorState
  view: IRenderView
  controller: EditorController
}

export default function CameraViews({ store, state, view, controller }: Props) {
  const { parts } = state.scene
  const all = visionCameras(parts)
  const selected = state.selectedIds.length === 1 ? state.selectedIds[0] : undefined
  // A camera that no tag needs costs nothing until someone selects it.
  const cameras = useMemo(() => all.filter((c) => isRead(c) || c.partId === selected), [all, selected])
  const ids = cameras.map((c) => c.partId).join('\n')
  const [picked, setPicked] = useState<string>()
  useEffect(() => setPicked((old) => (cameras.some((c) => c.partId === selected) ? selected : old)), [cameras, selected])
  const shown = cameras.find((c) => c.partId === picked) ?? cameras[0]

  useEffect(() => {
    let parts: unknown, frame: unknown, at = -Infinity
    const look = () => {
      const s = store.getState()
      if (!ids || document.hidden || (s.running && !s.paused)) return
      const now = performance.now()
      if (s.scene.parts === parts && controller.lastFrame === frame && now - at < STILL_MS) return
      if (!ids.split('\n').map((id) => controller.vision.look(id)).every(Boolean)) return
      parts = s.scene.parts
      frame = controller.lastFrame
      at = now
    }
    look()
    const timer = setInterval(look, IDLE_MS)
    return () => clearInterval(timer)
  }, [ids, store, controller])

  if (!shown) return null
  const name = (id: string) => {
    const part = parts.find((p) => p.id === id)
    return part ? partDisplayName(part, parts) : id
  }
  return <>
    <SceneLayer cameras={cameras} ids={ids} view={view} controller={controller} />
    <section className="camera-window" aria-label={t(M.title)} data-testid="camera-window">
      <header>
        {cameras.length > 1
          ? <select aria-label={t(M.choose)} value={shown.partId} onChange={(e) => setPicked(e.target.value)}>
            {cameras.map((c) => <option key={c.partId} value={c.partId}>{name(c.partId)}</option>)}
          </select>
          : <strong>{name(shown.partId)}</strong>}
        <button type="button" aria-label={t(M.close)} title={t(M.close)} data-testid="camera-window-close" onClick={() => store.toggleShowCameras()}>✕</button>
      </header>
      <CameraPicture key={shown.partId} camera={shown} controller={controller} />
    </section>
  </>
}

function CameraPicture({ camera, controller }: { camera: VisionCamera; controller: EditorController }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [shown, setShown] = useState<Shown | null>(null)
  const { partId } = camera
  useEffect(() => controller.vision.watch(partId, (next) => {
    if ('reading' in next && canvas.current) draw(canvas.current, next)
    setShown(next)
  }), [controller, partId])
  const sight = shown && 'reading' in shown ? shown : null
  return <>
    <canvas ref={canvas} hidden={!sight} data-testid="camera-window-picture" />
    {!shown && <p>{t(M.waiting)}</p>}
    {shown && 'error' in shown && <p>{t(M.failed, { error: shown.error })}</p>}
    {sight && <ul data-testid="camera-window-readings">
      {sight.reading.codes.slice(0, LISTED).map((code, i) => {
        const pixels = modulePixels(code)
        return <li key={i} className="code" title={t(M.pixels, { pixels: pixels.toFixed(1) })}>{pixels < GOOD_MODULE_PX ? t(M.small, { text: code.text }) : code.text}</li>
      })}
      {!sight.reading.codes.length && <li>{t(M.noCodes)}</li>}
      {sight.reading.boxes && <li className="box">{t(M.boxes, { count: sight.reading.boxes.length })}</li>}
      {sight.run && sight.run.reads > 0 && <li>{t(M.reads, { count: sight.run.reads, last: sight.run.last })}</li>}
    </ul>}
    {!isRead(camera) && <p>{t(M.untagged)}</p>}
    {controller.sim.stepStats?.runtime?.kind === 'compatibility' && <p>{t(M.noReader)}</p>}
  </>
}

function draw(canvas: HTMLCanvasElement, { lens: { width, height }, rgba, mm, reading }: Sight) {
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width
    canvas.height = height
  }
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const image = ctx.createImageData(width, height)
  if (rgba) image.data.set(rgba)
  else if (mm) {
    // near is light, and nothing is black
    let near = Infinity, far = 0
    for (const d of mm) if (d) {
      near = Math.min(near, d)
      far = Math.max(far, d)
    }
    for (let i = 0; i < mm.length; i++) image.data.fill(mm[i] ? 255 - 200 * (mm[i]! - near) / Math.max(1, far - near) : 0, i * 4, i * 4 + 3)
  }
  for (let i = 3; i < image.data.length; i += 4) image.data[i] = 255
  ctx.putImageData(image, 0, 0)
  ctx.lineWidth = Math.max(2, width / 160)
  const style = getComputedStyle(canvas)
  const outline = (corners: readonly [number, number][], color: string) => {
    ctx.strokeStyle = style.getPropertyValue(color)
    ctx.beginPath()
    for (const [u, v] of corners) ctx.lineTo(u + 0.5, v + 0.5)
    ctx.closePath()
    ctx.stroke()
  }
  for (const box of reading.boxes ?? []) outline(box.corners, '--camera-box')
  for (const code of reading.codes) outline(code.corners, '--camera-code')
}

/** Lines over the 3D view: what each camera looks at, down to the belt, and the top of each box it found with its label. */
function SceneLayer({ cameras, ids, view, controller }: { cameras: VisionCamera[]; ids: string; view: IRenderView; controller: EditorController }) {
  const layer = useRef<SVGSVGElement>(null)
  // A drag makes new cameras on each frame. The loop reads them here, so it keeps what was seen last.
  const live = useRef(cameras)
  useEffect(() => {
    live.current = cameras
  }, [cameras])
  useEffect(() => {
    const seen = new Map<string, Shown>()
    const stops = ids.split('\n').map((id) => controller.vision.watch(id, (s) => seen.set(id, s)))
    let raf = 0
    const loop = () => {
      raf = requestAnimationFrame(loop)
      const svg = layer.current
      if (!svg) return
      const { left, top } = svg.getBoundingClientRect()
      const screen = new Screen(view, left, top)
      const now = controller.lastFrame?.simTime
      live.current.forEach((camera, i) => {
        const group = svg.children[i]
        const lens = view.cameraFeeds.lens(camera.id)
        if (!group) return
        const { width: w, height: h } = lens ?? { width: 0, height: 0 }
        const corners = lens ? [[0, 0], [w, 0], [w, h], [0, h]].map(([u, v]) => atHeight(lens, u! - 0.5, v! - 0.5, camera.surface)) : []
        // a lens that sees the horizon has no far edge on the belt
        const area = lens && corners.every((c) => c !== null) ? corners : []
        set(group.children[0]!, screen.path(area))
        set(group.children[1]!, area.map((c) => screen.path([lens!.eye, c])).join(''))
        const sight = seen.get(camera.partId)
        const boxes = sight && 'reading' in sight ? boxTops(sight, now) : []
        set(group.children[2]!, boxes.map((b) => screen.path(b.top)).join(''))
        label(group.children[3]!, boxes, screen)
      })
    }
    loop()
    return () => {
      cancelAnimationFrame(raf)
      for (const stop of stops) stop()
    }
  }, [ids, view, controller])
  return <svg ref={layer} className="camera-scene" aria-hidden="true" data-testid="camera-scene">
    {cameras.map((c) => <g key={c.partId}><path className="area" /><path className="edge" /><path className="box" /><g /></g>)}
  </svg>
}

interface Top {
  text: string
  top: Vec3[]
}

/** The tops of the boxes in a picture, moved on by how far the belt has run since. */
function boxTops({ lens, surface, time, reading, run }: Sight, now: number | undefined): Top[] {
  const axes = beltAxes(lens)
  const dt = run && now !== undefined ? Math.max(0, now - time) : 0
  const dx = (run?.motion.x ?? 0) * dt, dy = (run?.motion.y ?? 0) * dt
  return (reading.boxes ?? []).flatMap((box) => {
    const top = box.corners.flatMap(([u, v]): Vec3[] => {
      const p = atHeight(lens, u, v, surface + box.height)
      return p && axes ? [[p[0] + dx * axes.x[0] + dy * axes.y[0], p[1], p[2] + dx * axes.x[1] + dy * axes.y[1]]] : []
    })
    return top.length === 4 ? [{ text: box.label, top }] : []
  })
}

/** Draws points of the world on a layer whose corner is at `left`, `top` of the page. */
class Screen {
  private readonly eye: Vec3
  private readonly ahead: Vec3

  constructor(private readonly view: IRenderView, private readonly left: number, private readonly top: number) {
    const { px, py, pz, tx, ty, tz } = view.lookPose()
    const n = Math.hypot(tx - px, ty - py, tz - pz) || 1
    this.eye = [px, py, pz]
    this.ahead = [(tx - px) / n, (ty - py) / n, (tz - pz) / n]
  }

  at(p: Vec3): [number, number] {
    const { x, y } = this.view.worldToScreen(...p)
    return [Math.round(x - this.left), Math.round(y - this.top)]
  }

  depth(p: Vec3): number {
    return [0, 1, 2].reduce((sum, k) => sum + (p[k]! - this.eye[k]!) * this.ahead[k]!, 0)
  }

  /** The closed outline through these points, cut off just in front of the viewer. */
  path(points: readonly (Vec3 | null)[]): string {
    const kept: Vec3[] = []
    points.forEach((p, i) => {
      const q = points[(i + 1) % points.length]
      if (!p || !q) return
      const a = this.depth(p) - 0.1, b = this.depth(q) - 0.1
      if (a > 0) kept.push(p)
      if (a * b < 0) kept.push(p.map((v, k) => v + (q[k]! - v) * a / (a - b)) as Vec3)
    })
    return kept.length > 1 ? `M${kept.map((p) => this.at(p).join(' ')).join('L')}Z` : ''
  }
}

function set(path: Element, d: string) {
  if (path.getAttribute('d') !== d) path.setAttribute('d', d)
}

/** Writes each box's label at its middle. */
function label(group: Element, boxes: readonly Top[], screen: Screen) {
  const texts = boxes.flatMap(({ text, top }) => {
    const middle = [0, 1, 2].map((k) => top.reduce((sum, p) => sum + p[k]! / 4, 0)) as Vec3
    return text && screen.depth(middle) > 0.1 ? [{ text, at: screen.at(middle) }] : []
  })
  while (group.children.length > texts.length) group.lastElementChild!.remove()
  texts.forEach(({ text, at }, i) => {
    const el = group.children[i] ?? group.appendChild(document.createElementNS('http://www.w3.org/2000/svg', 'text'))
    if (el.textContent !== text) el.textContent = text
    const transform = `translate(${at[0]} ${at[1]})`
    if (el.getAttribute('transform') !== transform) el.setAttribute('transform', transform)
  })
}
