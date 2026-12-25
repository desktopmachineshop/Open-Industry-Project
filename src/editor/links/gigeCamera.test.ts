import { describe, expect, it } from 'vitest'
import type { TagChange } from '../../core/live/tagChanges'
import type { CameraFeedInfo, PictureTicket } from '../../render/api'
import { GigeCameraSession, gigeKey, gigeName, gigeSettings, type GigeApi, type GigeHost, type GigeStatus } from './gigeCamera'

const sensor = { exposureUs: 20_000, gainDb: 3, blackLevel: 0, gamma: 1, reverseX: false, reverseY: false, pixelFormat: 'Mono8' as const, trigger: false, line: '' }
const info = (over: Partial<CameraFeedInfo> = {}): CameraFeedInfo => ({
  id: 'p1/eye', partId: 'p1', link: 'eye', fovDeg: 60, width: 32, height: 16, fps: 15, near: 0.05, far: 50, depth: false, noise: 0, sensor, ...over,
})
const one = info()
const two = info({ id: 'p2/eye', partId: 'p2', width: 64 })
const [k1, k2] = [gigeKey(one.id), gigeKey(two.id)]
const options = { adapter: '10.0.0.1', separate: false, first: '' }

type Sent = Parameters<GigeApi['cameras']>[0] & { resume?: boolean }
type Camera = NonNullable<GigeStatus['cameras']>[number]

/** A shell that keeps its cameras while pages come and go, and the memory of the person's computer. */
function computer() {
  const c = {
    saved: null as string | null,
    ms: 0,
    /** what the shell has on the network, or null */
    on: null as Sent | null,
    allowed: false,
    sent: [] as [call: string, list: Sent][],
    closed: 0,
    /** what the next calls answer instead */
    says: {} as Partial<GigeStatus>,
    each: {} as Partial<Camera>,
    pulses: [] as number[],
    lent: [] as string[],
  }
  const status = (): GigeStatus =>
    c.on
      ? {
          error: '', adapter: '10.0.0.1', problem: '', without: [], asking: false, refused: '', searched: null,
          cameras: c.on.cameras.map(({ key }) => ({
            key, address: '10.0.0.1', stream: null, client: null, changed: false, streaming: false, frames: 0, resent: 0, problem: '', fps: null, target: null, ...c.each,
          })),
          ...c.says,
        }
      : { error: 'The cameras are off', off: true, ...c.says }
  const take = (call: string, list: Sent): GigeStatus => {
    c.sent.push([call, list])
    if (!c.says.error && (call === 'open' || c.on)) c.on = list
    return status()
  }
  /** The editor of one page. */
  const page = (cams: CameraFeedInfo[], project = 'line') => {
    let draw: (key: number, to: PictureTicket) => Promise<void> = () => Promise.reject(new Error('not asked'))
    const p = { cams, project, loading: false, sends: [] as [string, PictureTicket][], notices: [] as (string | null)[], tags: null as { names: readonly string[]; tell: Parameters<GigeHost['onTags']>[1] } | null }
    const api: GigeApi = {
      adapters: async () => ({ adapters: [] }),
      open: async (o) => {
        if (o.resume && !c.allowed) return { error: 'Turn the cameras on again', denied: true }
        c.allowed ||= !c.says.error
        return take('open', o)
      },
      cameras: async (o) => take('cameras', o),
      status: async () => status(),
      lend: async ({ first }) => (c.lent.push(first), status()),
      pulse: (key) => void c.pulses.push(key),
      close: async () => ((c.on = null), (c.allowed = false), c.closed++),
      onPicture: (d) => ((draw = d), () => undefined),
    }
    const host: GigeHost = {
      feeds: { list: () => p.cams, send: async (id, to) => p.cams.some((x) => x.id === id) && (p.sends.push([id, to]), true) },
      nameOf: (id) => (id === 'p1' ? 'Kamera Tür 1 left side' : 'Two'),
      loading: () => p.loading,
      project: () => p.project,
      memory: { read: () => c.saved, write: (text) => void (c.saved = text) },
      onTags: (names, tell) => ((p.tags = { names, tell }), () => void (p.tags = null)),
      onNotice: (n) => void p.notices.push(n && [n.why, ...n.cameras.map((x) => x.id)].join(' ')),
      now: () => c.ms,
    }
    return Object.assign(p, { s: new GigeCameraSession(api, host), draw: (key: number, to: PictureTicket) => draw(key, to) })
  }
  return Object.assign(c, { page })
}

const keys = (list: Sent | null) => list?.cameras.map((x) => x.key)

describe('network camera session', () => {
  it('sends the cameras of the scene, and a later change of them once', async () => {
    const pc = computer(), p = pc.page([one, two])
    await p.s.start(options)
    expect(p.s.state()).toMatchObject({ on: true, options, error: '', cameras: [{ id: 'p1/eye', address: '10.0.0.1' }, { id: 'p2/eye', name: 'Two' }] })
    expect(pc.sent[0]).toMatchObject(['open', { ...options, resume: false, cameras: [{ key: k1, name: 'Kamera Tur 1 le', camera: { width: 32, exposureUs: 20_000 } }, { key: k2, camera: { width: 64 } }] }])
    pc.ms = 5000
    await p.s.update()
    const quiet = pc.sent.length
    await p.s.update()
    expect(pc.sent).toHaveLength(quiet)
    p.cams = [one, { ...two, sensor: { ...sensor, exposureUs: 500 } }]
    pc.each = { client: '10.0.0.2', streaming: true, frames: 7 }
    await p.s.update()
    await p.s.update()
    expect(pc.sent).toHaveLength(quiet + 1)
    expect(pc.sent.at(-1)).toMatchObject(['cameras', { loading: false, cameras: [{ key: k1 }, { key: k2, camera: gigeSettings(p.cams[1]!) }] }])
    expect(p.s.state().cameras[1]).toMatchObject({ client: '10.0.0.2', streaming: true, frames: 7 })
  })

  it('stays on when the page is loaded again, and says that parts are still loading', async () => {
    const pc = computer(), before = pc.page([one, two])
    await before.s.start(options)
    before.s.dispose()
    const after = pc.page([])
    after.loading = true
    expect(after.s.state().on).toBe(true)
    await after.s.update()
    expect(pc.sent.at(-1)).toMatchObject(['open', { resume: true, loading: true, cameras: [] }])
    after.cams = [two, one]
    after.loading = false
    pc.ms = 2000
    await after.s.update()
    expect(pc.sent.at(-1)![1].loading).toBe(true)
    pc.ms = 9000
    await after.s.update()
    // The same cameras, known by the same keys.
    expect(pc.sent.at(-1)).toMatchObject(['cameras', { loading: false, cameras: [{ key: k2 }, { key: k1 }] }])
    expect([after.s.state().on, pc.closed]).toEqual([true, 0])
  })

  it('stays on without a camera, after an error, without its network and after the shell went off', async () => {
    const pc = computer(), p = pc.page([one])
    await p.s.start(options)
    p.cams = []
    await p.s.update()
    expect([p.s.state().on, keys(pc.on)]).toEqual([true, []])
    p.cams = [one]
    pc.says = { error: 'not connected' }
    await p.s.update()
    await p.s.update()
    expect(p.s.state()).toMatchObject({ on: true, problem: 'not connected', error: '' })
    pc.says = { problem: 'eth0 is away' }
    await p.s.update()
    expect(p.s.state()).toMatchObject({ on: true, problem: 'eth0 is away' })
    pc.says = {}
    pc.on = null
    await p.s.update()
    await p.s.update()
    expect([p.s.state().on, p.s.state().problem, keys(pc.on)]).toEqual([true, '', [k1]])
    expect(pc.closed).toBe(0)
  })

  it('goes off when the person turns it off, and stays off for the next page', async () => {
    const pc = computer(), p = pc.page([one])
    await p.s.start(options)
    p.s.stop()
    await p.s.update()
    expect([p.s.state().on, pc.on, pc.closed]).toEqual([false, null, 1])
    const next = pc.page([one])
    await next.s.update()
    expect([next.s.state().on, next.s.state().options, pc.on]).toEqual([false, options, null])
  })

  it('goes back to what it was when the person says no, and off where nobody said yes', async () => {
    const pc = computer(), p = pc.page([one])
    pc.says = { error: 'The cameras were not turned on' }
    await p.s.start(options)
    expect(p.s.state()).toMatchObject({ on: false, error: 'The cameras were not turned on' })
    pc.says = {}
    await p.s.start(options)
    pc.says = { error: 'No' }
    await p.s.start({ ...options, adapter: '10.7.0.1', separate: true })
    pc.says = {}
    await p.s.update()
    expect(p.s.state()).toMatchObject({ on: true, options, error: 'No' })
    p.s.dispose()
    pc.allowed = false
    const next = pc.page([one])
    await next.s.update()
    expect(next.s.state()).toMatchObject({ on: false, error: 'Turn the cameras on again' })
  })

  it('follows the adapter when its address changes', async () => {
    const pc = computer(), p = pc.page([one])
    await p.s.start(options)
    pc.says = { adapter: '10.0.0.7' }
    await p.s.update()
    expect(p.s.state().options.adapter).toBe('10.0.0.7')
    expect(pc.page([one]).s.state().options.adapter).toBe('10.0.0.7')
  })

  it('leaves out a camera in its own project only', async () => {
    const pc = computer(), p = pc.page([one, two])
    await p.s.start(options)
    await p.s.include('p1/eye', false)
    expect([keys(pc.on), p.s.state().cameras.map((c) => c.included)]).toEqual([[k2], [false, true]])
    p.s.dispose()
    const same = pc.page([one, two]), other = pc.page([one, two], 'another')
    await other.s.update()
    expect(keys(pc.on)).toEqual([k1, k2])
    await same.s.update()
    expect(keys(pc.on)).toEqual([k2])
    await same.s.include('p1/eye', true)
    expect(keys(pc.on)).toEqual([k1, k2])
  })

  it('sends the picture that the shell asks for by its key', async () => {
    const p = computer().page([one, two]), to = { page: 'x', n: 4 }
    await p.draw(k2, to)
    expect(p.sends).toEqual([['p2/eye', to]])
    p.cams = [one]
    await expect(p.draw(k2, to)).rejects.toThrow(/not in the scene/)
  })

  it('triggers on each rising edge of the tag, also one within a frame, and only while it is on', async () => {
    const triggered = info({ sensor: { ...sensor, trigger: true, line: 'Shoot' } })
    const pc = computer(), p = pc.page([triggered, two, info({ id: 'p3/eye', partId: 'p3', sensor: triggered.sensor })])
    await p.s.update()
    expect(p.tags).toBeNull()
    await p.s.start(options)
    await p.s.include('p3/eye', false)
    const tell = (values: [string, boolean][], levels = false) => p.tags!.tell(values.map(([tag, value]): TagChange => ({ t: 0, tag, value })), levels)
    expect(p.tags!.names).toEqual(['Shoot'])
    // A tag that is on already is not a trigger.
    tell([['Shoot', true]], true)
    tell([['Shoot', false]])
    expect(pc.pulses).toEqual([])
    tell([['Shoot', true], ['Shoot', false], ['Other', true], ['Shoot', true], ['Shoot', true]])
    expect(pc.pulses).toEqual([k1, k1])
    // The value is remembered while the cameras change.
    p.cams = [triggered]
    await p.s.update()
    tell([['Shoot', true], ['Shoot', false]])
    expect(pc.pulses).toHaveLength(2)
    p.s.stop()
    await p.s.update()
    expect(p.tags).toBeNull()
  })

  it('warns once while a camera streams that it stays below its target, and takes that back when the client stops', async () => {
    const pc = computer(), p = pc.page([one])
    await p.s.start(options)
    const at = async (ms: number, fps: number | null, streaming = true) => {
      pc.ms = ms
      pc.each = { streaming, fps, target: 30 }
      await p.s.update()
      return p.s.state().cameras[0]!.slow
    }
    const slow = []
    for (const [ms, fps] of [[0, null], [1000, 20], [5000, 20], [6000, 20], [9000, 20]] as const) slow.push(await at(ms, fps))
    expect(slow).toEqual([false, false, false, true, true])
    expect(p.notices).toEqual(['slow p1/eye'])
    expect([await at(10_000, 30), await at(11_000, 20), await at(16_000, 20)]).toEqual([false, false, true])
    expect(p.notices).toHaveLength(1)
    await at(17_000, null, false)
    await at(18_000, 20)
    await at(23_000, 20)
    expect(p.notices).toEqual(['slow p1/eye', null, 'slow p1/eye'])
    p.s.stop()
    await p.s.update()
    expect(p.notices).toHaveLength(4)
  })

  it('tells once that a camera needs an address, and asks for it when the person says so', async () => {
    const pc = computer(), p = pc.page([one])
    await p.s.start({ ...options, separate: true, first: '10.0.0.50' })
    p.cams = [one, two]
    pc.says = { without: [k2] }
    await p.s.update()
    await p.s.update()
    expect(p.s.state().cameras.map((c) => c.without)).toEqual([false, true])
    expect(p.notices).toEqual(['address p2/eye'])
    pc.says = { without: [k2], refused: 'No administrator' }
    await p.s.lend()
    expect([pc.lent, p.s.state().refused, p.s.state().on]).toEqual([['10.0.0.50'], 'No administrator', true])
    pc.says = {}
    await p.s.lend()
    await p.s.update()
    expect([p.s.state().refused, p.notices]).toEqual(['', ['address p2/eye', null]])
  })

  it('starts from nothing when what was saved cannot be read', () => {
    for (const text of ['{', '7', '{"on":"yes","leftOut":[["a"],3]}']) {
      const pc = computer()
      pc.saved = text
      expect(pc.page([one]).s.state()).toMatchObject({ on: false, options: { adapter: '', separate: false, first: '' }, cameras: [{ included: true }] })
    }
  })

  it('leaves exposure out of a depth camera and keeps names to 15 plain characters', () => {
    expect(gigeSettings(info({ depth: true }))).toMatchObject({ exposureUs: 10_000, gainDb: 0, depth: true, line: false })
    expect(gigeName('  カメラ  ')).toBe('')
  })
})
