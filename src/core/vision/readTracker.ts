// One read a label. A camera sees the same label in many pictures while it passes, so a label is followed from picture
// to picture and only the first sight of it is a read. Two boxes with the same code are told apart by where they are.

export interface SeenCode {
  text: string
  /** where it is on the belt (m) */
  x: number
  y: number
}

/** The fastest a label not yet seen to move is looked for (m/s). */
const TOP_SPEED = 2.5
/** How far a label may be from where it was expected (m). */
const SLACK = 0.1
/** Slower than this, a label may only seem to move (m/s). */
const STILL = 0.05
/** A label unseen this long (simulated s) is gone, unless it was in the picture before this one. Shorter gaps are
 *  pictures it could not be read in. */
const HOLD = 2

interface Track extends SeenCode {
  t: number
  vx: number
  vy: number
  moving: boolean
}

export class ReadTracker {
  private tracks: Track[] = []
  /** The way labels last moved. Until one has moved, the left of the picture counts as the front. */
  private ahead = { x: -1, y: 0 }
  /** when the last picture was taken */
  private last = -1

  /** How the labels in view move (m/s): as the last one that was seen in two pictures. */
  get motion(): { x: number; y: number } {
    const last = this.tracks.filter((k) => k.moving).at(-1)
    return last ? { x: last.vx, y: last.vy } : { x: 0, y: 0 }
  }

  /** The texts seen for the first time in the picture taken at `t`, simulated seconds, the leading one first. Call it
   *  in order of time. */
  see(codes: readonly SeenCode[], t: number): string[] {
    this.tracks = this.tracks.filter((k) => t - k.t <= HOLD || k.t === this.last)
    this.last = t
    // Boxes on one belt move together, so a new label is expected to move as the last one did.
    const belt = this.tracks.filter((k) => k.moving).at(-1)
    const pairs: { code: SeenCode; track: Track; off: number }[] = []
    for (const code of codes) for (const track of this.tracks) {
      if (track.text !== code.text) continue
      const off = offTrack(track, code, t, belt)
      if (off !== null) pairs.push({ code, track, off })
    }
    pairs.sort((a, b) => a.off - b.off)
    const matched = new Map<SeenCode, Track>()
    const taken = new Set<Track>()
    for (const { code, track } of pairs) {
      if (matched.has(code) || taken.has(track)) continue
      matched.set(code, track)
      taken.add(track)
    }
    const unseen: SeenCode[] = []
    for (const code of codes) {
      const track = matched.get(code)
      if (!track) {
        this.tracks.push({ ...code, t, vx: 0, vy: 0, moving: false })
        unseen.push(code)
        continue
      }
      const dt = t - track.t
      if (dt > 0) {
        track.vx = (code.x - track.x) / dt
        track.vy = (code.y - track.y) / dt
        track.moving = true
        if (Math.hypot(track.vx, track.vy) > STILL) this.ahead = { x: track.vx, y: track.vy }
      }
      track.x = code.x
      track.y = code.y
      track.t = t
    }
    const front = (c: SeenCode) => c.x * this.ahead.x + c.y * this.ahead.y
    return unseen.sort((a, b) => front(b) - front(a)).map((c) => c.text)
  }
}

/** How far `code` is from the way `track` was going, or null when it is too far to be the same label. */
function offTrack(track: Track, code: SeenCode, t: number, belt: Track | undefined): number | null {
  const dt = t - track.t
  const dx = code.x - track.x, dy = code.y - track.y
  const by = track.moving ? track : belt
  if (!by) {
    const off = Math.hypot(dx, dy)
    return off <= SLACK + TOP_SPEED * dt ? off : null
  }
  // The belt may stop, or run half as fast again, before the next picture: any point along that stretch will do.
  const sx = by.vx * dt * 1.5, sy = by.vy * dt * 1.5
  const len2 = sx * sx + sy * sy
  const k = len2 > 0 ? Math.min(1, Math.max(0, (dx * sx + dy * sy) / len2)) : 0
  return Math.hypot(dx - k * sx, dy - k * sy) <= SLACK ? Math.hypot(dx - sx / 1.5, dy - sy / 1.5) : null
}
