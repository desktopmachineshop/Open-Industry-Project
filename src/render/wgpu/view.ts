import type { BoxFrame } from '../../core/frame'
import { prepareCoreWasm } from '../../core/wasmStore'
import type { PartPackage } from '../../core/parts/partPackage'
import type { Vec3 } from '../../core/rig/rigPose'
import type { PartInstance, SceneJSON } from '../../core/types'
import type { DisplayUnits } from '../../core/units'
import type {
  FocusOptions, GizmoConstraint, GizmoHandle, GizmoSnap, GizmoState, GuardWallPoint, IRenderView,
  PilotHandlers, ProjectionMode, ResizeHandle, RobotHandle, ViewDirection,
} from '../api'
import type { Pose } from '../scene/projection'
import { warmConveyors } from '../scene/finishes'
import { centre } from '../scene/queries'
import { nativeViewport, sceneAssets } from './load'
import { createSession, ViewScene, type Session, type ViewCallbacks } from './session'

export { ViewScene }

type Arg<K extends keyof IRenderView> = IRenderView[K] extends (arg: infer A) => void ? A : never

export async function createView(container: HTMLElement, callbacks: ViewCallbacks, signal: AbortSignal, gpu: boolean, immersive = false): Promise<IRenderView | null> {
  await prepareCoreWasm(['drawing', 'motion'])
  if (signal.aborted) return null
  const { assets, stage } = sceneAssets()
  const scene = stage ?? new ViewScene(assets)
  let session: Session | null = null
  try {
    if (nativeViewport()) {
      session = await createSession(container, callbacks, signal, scene, 'Native')
    } else if (gpu) {
      try {
        session = await createSession(container, callbacks, signal, scene, 'WebGPU')
      } catch (error) {
        if (signal.aborted) return null
        console.warn('[oip] WebGPU initialization failed. Requesting WebGL 2.', error)
      }
    }
    if (!session && !signal.aborted) session = await createSession(container, callbacks, signal, scene, 'WebGL', immersive)
    return session ? new WgpuView(session) : null
  } finally {
    if (!session) {
      scene.warehouse.dispose()
      assets.dispose()
    }
  }
}

/** The editor only sends document operations, poses and device input. No renderer object leaves this boundary. */
class WgpuView implements IRenderView {
  constructor(private readonly session: Session) {}
  private get factory() { return this.session.factory }
  /** @internal test hook */
  get lastFrameSimTime() { return this.factory.frame?.simTime ?? 0 }
  /** @internal test hook */
  get animClock() { return this.lastFrameSimTime }
  private get nav() { return this.session.navigation }
  private get tools() { return this.session.tools }
  private get queries() { return this.session.queries }
  private get walk() { return this.session.walk }
  get cameraFeeds() { return this.session.feeds }

  syncScene(scene: SceneJSON, opts?: { load?: boolean }) { this.session.sync(scene, opts?.load) }
  setHoldDeparted(on: boolean) { this.factory.hold(on) }
  setSelection(ids: readonly string[]) {
    this.nav.selection = ids
    this.session.selection.choose(ids)
    this.tools.invalidate()
  }
  setRigNodeHighlight(sel: Arg<'setRigNodeHighlight'>) { this.session.selection.highlight(sel) }
  setGripArea(area: Arg<'setGripArea'>) { this.tools.grip.area = area; this.tools.invalidate() }
  setGripAreaShown(on: boolean) { this.tools.grip.enabled = on; this.tools.invalidate() }
  get gripAreaShown() { return this.tools.grip.enabled }
  refreshPackage(id: string) { this.session.refresh(id) }
  replaceBehavior(previous: PartPackage, next: PartPackage) { this.factory.replaceBehavior(previous, next) }
  rigLinkGizmo(id: string, link: string) { return this.factory.machines.get(id)?.gizmo(link) ?? null }
  rigLinkCentre(id: string, link: string) {
    const bounds = this.queries.bounds([id], link)
    return bounds ? centre(bounds) : this.rigLinkGizmo(id, link)?.worldPos ?? null
  }
  setStaging(id: string | null) {
    const before = this.factory.staging
    if (before === id) return
    this.factory.stage(id)
    this.session.arrows.sync([before, id].filter((v): v is string => v !== null))
  }
  warmConveyorTextures() { warmConveyors(this.session.atlas) }
  warmPart(part: PartInstance) { this.factory.warm(part) }
  heldParts() { return this.factory.pending }
  whenPartsRevealed() { return this.session.reveal() }
  flashSnap(x: number, z: number, y = 0) { this.tools.flash([x, y, z]) }
  setFlowArrowsVisible(on: boolean) { this.session.arrows.show(on) }
  setGridVisible(on: boolean) { this.session.setGrid(on) }
  setPresents(on: boolean) { this.session.factory.setPresents(on) }
  setDisplayUnits(units: DisplayUnits) { this.tools.units = units; this.tools.invalidate() }

  applyBoxFrame(frame: BoxFrame) {
    this.factory.apply(frame)
    this.session.handoffMotion()
  }
  applyIdlePose(id: string, pose: Parameters<IRenderView['applyIdlePose']>[1]) { this.factory.idle(id, pose) }
  setHandPosed(ids: readonly string[]) { this.factory.setHandPosed(ids) }
  clearBoxes() { this.factory.stop() }
  setRunning(on: boolean) {
    if (this.queries.running === on) return
    this.queries.running = on
    if (!on) this.factory.stop()
  }
  resetFrameClock() { this.session.resetClock() }

  setRobotGizmo(id: string | null) { this.tools.robot.id = id; this.tools.invalidate() }
  pickRobotHandle(x: number, y: number) { return this.tools.robot.show(this.nav.camera, undefined, { x, y }) }
  setRobotHighlight(h: RobotHandle | null) { this.tools.robot.hover = h; this.tools.invalidate() }
  beginRobotDrag(h: RobotHandle, x: number, y: number) {
    this.tools.robot.begin(h, this.nav.camera, x, y)
    this.tools.invalidate()
  }
  robotDragResult(x: number, y: number, free?: boolean) {
    this.tools.invalidate()
    return this.tools.robot.result(x, y, free)
  }
  endRobotDrag() { this.tools.robot.end(); this.tools.invalidate() }
  hasRigGizmo(id: string) { return this.tools.robot.has(id) }
  rigGizmoJointAngle(id: string, i: number) { return this.tools.robot.angle(id, i) }
  poseRigGizmoJoint(id: string, i: number, value: number) { this.tools.robot.set(id, i, value); this.tools.invalidate() }
  rigJointPose(id: string) { return this.tools.robot.hasJoints(id) ? { ...this.factory.machines.get(id)!.joints } : null }
  setRigJointPose(id: string, pose: Record<string, number>) { this.tools.robot.pose(id, pose); this.tools.invalidate() }
  rigJogged(id: string) { return this.factory.machines.get(id)?.jogged ?? false }
  resetRigJog(id: string) { this.factory.machines.get(id)?.jog(); this.tools.invalidate() }

  pickPart(x: number, y: number) { return this.queries.pickPart(x, y) }
  pickPartsAt(x: number, y: number) { return this.queries.pickPartsAt(x, y) }
  pickRigLink(x: number, y: number, id: string) { return this.queries.pickRigLink(x, y, id) }
  pickBox(x: number, y: number) { return this.queries.pickBox(x, y) }
  groundPoint(x: number, y: number) { return this.queries.groundPoint(x, y) }
  measurePoint(x: number, y: number) { return this.queries.measurePoint(x, y) }
  surfaceBelow(part: PartInstance, exclude: ReadonlySet<string>) { return this.queries.surfaceBelow(part, exclude) }
  surfacesBelow(parts: readonly PartInstance[], exclude: ReadonlySet<string>) { return this.queries.surfacesBelow(parts, exclude) }
  prepareSurface(x: number, y: number) { return this.session.prepareSurface(x, y) }
  surfaceAt(x: number, y: number, exclude?: ReadonlySet<string>) { return this.queries.surfaceAt(x, y, exclude) }
  partsInRect(x: number, y: number, u: number, v: number) { return this.queries.partsInRect(x, y, u, v) }
  cargoBodiesInRect(x: number, y: number, u: number, v: number) { return this.queries.cargoBodiesInRect(x, y, u, v) }

  setGizmo(state: GizmoState | null) { this.tools.transform.state = state; this.tools.invalidate() }
  pickGizmoHandle(x: number, y: number) { return this.tools.transform.layout(this.nav.camera, undefined, { x, y }) }
  setGizmoHighlight(h: GizmoHandle | null) { this.tools.transform.hover = h; this.tools.invalidate() }
  beginGizmoDrag(h: GizmoHandle, x: number, y: number) {
    this.tools.transform.begin(h, this.nav.camera, x, y)
    this.tools.invalidate()
  }
  gizmoDragDelta(x: number, y: number, snap?: GizmoSnap | null) {
    this.tools.invalidate()
    return this.tools.transform.delta(x, y, snap)
  }
  gizmoConstrain(target: GizmoConstraint) { this.tools.transform.constrain(target); this.tools.invalidate() }
  endGizmoDrag() { this.tools.transform.end(); this.tools.invalidate() }
  setTransformReadout(text: string | null) { this.tools.text = text; this.tools.invalidate() }
  setResizeHandles(part: PartInstance | null) { this.tools.resize.setPart(part); this.tools.invalidate() }
  setSideGuardMode(on: boolean) { this.tools.resize.setGuardMode(on); this.tools.invalidate() }
  pickGuardWall(x: number, y: number) { return this.tools.resize.pickWall(this.nav.camera, x, y) }
  setGuardWallHover(h: GuardWallPoint | null) { this.tools.resize.ghost = h; this.tools.invalidate() }
  setSelectedGuardOpening(sel: Arg<'setSelectedGuardOpening'>) { this.tools.resize.selected = sel; this.tools.invalidate() }
  beginGuardWallDrag(guard: 'left' | 'right') { this.tools.resize.beginWall(guard); this.tools.invalidate() }
  setGuardJunctionOpenings(j: Arg<'setGuardJunctionOpenings'>) { this.tools.resize.junctions = j }
  pickResizeHandle(x: number, y: number) { return this.tools.resize.show(this.nav.camera, undefined, { x, y }) }
  setResizeHighlight(h: ResizeHandle | null) { this.tools.resize.hover = h; this.tools.invalidate() }
  beginResizeDrag(h: ResizeHandle, x: number, y: number) {
    this.tools.resize.begin(h, this.nav.camera.ray(x, y))
    this.tools.invalidate()
  }
  resizeDragExtent(x: number, y: number) { return this.tools.resize.extent(this.nav.camera, x, y) }
  resizeDragPoint(x: number, y: number) { return this.tools.resize.point(this.nav.camera.ray(x, y)) }
  endResizeDrag() { this.tools.resize.end(); this.tools.invalidate() }
  setRuler(a: Vec3 | null, b: Vec3 | null) { this.tools.ruler = a && b ? { a, b } : undefined; this.tools.invalidate() }

  snapToAxis(dir: ViewDirection) { this.nav.snap(dir) }
  focusOn(ids: readonly string[], opts?: FocusOptions) { return this.nav.focus(this.factory.parts.values(), ids, opts) }
  startFollow(ids: readonly string[]) { this.nav.follow(ids) }
  stopFollow() { this.nav.stopFollow() }
  isFollowing() { return this.nav.follows }
  isNavigating() { return this.nav.navigating }
  ownsFlightControls() { return this.nav.ownsFlightControls }
  setMouse3dMotion(m: Parameters<IRenderView['setMouse3dMotion']>[0]) { this.nav.setMouse3dMotion(m) }
  cameraPose() { return { ...this.nav.camera.pose } }
  restingPose() { return { ...this.nav.resting } }
  lookPose() { return this.cameraPose() }
  zoomWheel(e: WheelEvent) { this.nav.wheel(e) }
  pointerDownThrough(e: PointerEvent) { this.session.canvas.dispatchEvent(new PointerEvent(e.type, e)) }
  setProjection(mode: ProjectionMode) { if (this.nav.mode !== mode) this.nav.projection(mode) }
  projectionMode() { return this.nav.mode }
  projectionAuto() { return this.nav.auto }
  loadProjection(mode: ProjectionMode, auto: boolean) { this.nav.projection(mode, auto, false) }
  get onProjectionChanged() { return this.nav.onProjectionChanged }
  set onProjectionChanged(cb: IRenderView['onProjectionChanged']) { this.nav.onProjectionChanged = cb }
  get onRightClick() { return this.nav.onRightClick }
  set onRightClick(cb: IRenderView['onRightClick']) { this.nav.onRightClick = cb }
  get onCameraSettled() { return this.nav.onCameraSettled }
  set onCameraSettled(cb: IRenderView['onCameraSettled']) { this.nav.onCameraSettled = cb }
  setCameraPose(pose: Pose, opts?: { instant?: boolean }) { this.nav.setPose(pose, opts?.instant) }
  partWorldPosition(id: string) { return this.queries.partWorldPosition(id) }
  worldToScreen(x: number, y: number, z: number) { return this.nav.camera.project([x, y, z]) }

  setPilotActive(on: boolean, handlers?: PilotHandlers) {
    if (on) this.walk.enter(handlers, this.isVRPresenting())
    else {
      this.session.headset?.exit()
      this.walk.exit()
    }
    this.tools.invalidate()
  }
  vrSupported() { return Promise.resolve(!!this.session.headset) }
  enterVR(onChange?: (on: boolean) => void) { return this.session.headset?.enter(onChange) ?? Promise.resolve(false) }
  exitVR() { this.session.headset?.exit() }
  isVRPresenting() { return !!this.session.headset?.presenting }
  /** @internal test hook */
  vrState() { return this.session.headset?.state ?? null }
  pilotLookBox() { return this.walk.box() }
  pilotLookParts() { return this.walk.parts() }
  pilotLookLink(id: string) { return this.walk.link(id) }
  pilotLookDockLeaf() { return this.walk.door() }
  pilotHoldPoint() { return this.walk.held }
  setPilotSpeedLimit(limit: number | null) { this.walk.speedLimit = limit }
  pilotBodyPosition() { return this.walk.pose?.position ?? null }
  pilotPose() { return this.walk.pose }
  pilotSetMove(fwd: number, strafe: number) { this.walk.move(fwd, strafe) }
  pilotLook(x: number, y: number) { this.walk.look(x, y) }
  pilotInteract() { this.walk.interact() }
  setPilotAimLive(live: boolean) { this.walk.aim = live }
  setPilotAvatars(avatars: Arg<'setPilotAvatars'>) { this.walk.setAvatars(avatars) }

  showRotationFeedback(angle: number | null) { this.tools.angle = angle; this.tools.invalidate() }
  getStats() { return this.session.stats() }

  /** @internal test hook */
  auditMergeCoherence() { return this.factory.audit() }
  dispose() { this.session.dispose() }
}
