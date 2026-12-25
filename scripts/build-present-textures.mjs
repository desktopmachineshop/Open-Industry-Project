// Generates the Christmas wrapping for the cargo box (public/textures/Present*.webp) for the mesh built in
// src/render/parts/cargoBoxMesh.ts. Rerun it after changing that mesh's layout.
//
// Run: node scripts/build-present-textures.mjs [--preview <dir>]
//
// Every texel is computed here, from noise and SVG drawn in this file, so the textures have no source but this
// script (THIRD_PARTY_NOTICES.md "3D models, textures and other media").
//
// As for the cardboard (build-box-textures.mjs), nothing is painted in UV space. The mesh's UV triangles are
// rasterized, each texel keeps the box-space position and normal it maps to, and the paper, folds, ribbon, bow and
// tag are drawn in metres on the default 0.6 x 0.4 x 0.4 m box. The part's own size then stretches them.
//
// The bow is relief in the normal map, not geometry. The drawn box stays inside its collider, so presents still
// stack, and a beam or a suction cup meets the surface it appears to meet.
//
// The ribbon, bow and folds are the same on every paper, so the papers share one normal and one roughness map.
import sharp from 'sharp'
import { mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from './lib/cliVite.mjs'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const TEXTURES = join(repo, 'public', 'textures')
// Bake at four times the shipping resolution to filter the narrow strokes.
const SIZE = 2048
const OUTPUT_SIZE = 512
const HALF = [0.3, 0.2, 0.2]
const previewAt = process.argv.indexOf('--preview')
const PREVIEW = previewAt > 0 ? process.argv[previewAt + 1] : null

const clamp = (x) => Math.max(0, Math.min(1, x))
const smooth = (t) => t * t * (3 - 2 * t)
/** 0 below `a`, 1 above `b` (or the reverse when a > b) */
const step = (a, b, x) => smooth(clamp((x - a) / (b - a)))

function hash3(x, y, z) {
  let h = Math.imul(x, 0x8da6b343) ^ Math.imul(y, 0xd8163841) ^ Math.imul(z, 0xcb1ab31f)
  h = Math.imul(h ^ (h >>> 13), 0x5bd1e995)
  return ((h ^ (h >>> 15)) >>> 0) / 4294967296
}
function noise(x, y, z) {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z)
  const u = smooth(x - xi), v = smooth(y - yi), w = smooth(z - zi)
  const lerp = (a, b, t) => a + (b - a) * t
  const c = (dx, dy, dz) => hash3(xi + dx, yi + dy, zi + dz)
  return lerp(
    lerp(lerp(c(0, 0, 0), c(1, 0, 0), u), lerp(c(0, 1, 0), c(1, 1, 0), u), v),
    lerp(lerp(c(0, 0, 1), c(1, 0, 1), u), lerp(c(0, 1, 1), c(1, 1, 1), u), v),
    w,
  )
}

// ---------------------------------------------------------------- papers

/** A six-armed snowflake about the origin, `r` units from the centre to a tip. */
function snowflake(r, color, width) {
  let arms = ''
  for (let a = 0; a < 360; a += 60) {
    arms += `<path transform="rotate(${a})" d="M0 0 V${-r} M${-r * 0.3} ${-r * 0.88} L0 ${-r * 0.58} L${r * 0.3} ${-r * 0.88}"/>`
  }
  return `<g fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round">${arms}</g>`
}
const at = (x, y, inner) => `<g transform="translate(${x} ${y})">${inner}</g>`
/** The same motif at the tile's centre and its four corners, which repeats as a staggered grid. */
const staggered = (inner) => at(50, 50, inner) + [[0, 0], [100, 0], [0, 100], [100, 100]].map(([x, y]) => at(x, y, inner)).join('')
/** Small dots between the motifs. */
const dots = (color) => [[0, 50], [100, 50], [50, 0], [50, 100]].map(([x, y]) => `<circle cx="${x}" cy="${y}" r="4.5" fill="${color}"/>`).join('')
const tree = `<path d="M0 -22 L11 -6 H5 L15 9 H7 L19 24 H-19 L-7 9 H-15 L-5 -6 H-11 Z" fill="#dfead2"/>
  <rect x="-3.5" y="24" width="7" height="6" fill="#dfead2"/>
  <path d="M0 -31 L2.6 -25.4 L8.6 -24.6 L4.2 -20.4 L5.3 -14.4 L0 -17.4 L-5.3 -14.4 L-4.2 -20.4 L-8.6 -24.6 L-2.6 -25.4 Z" fill="#f0bd45"/>`

/** `tile` is a seamless SVG on a 100 x 100 field, repeated every `pitch` metres. */
const PAPERS = [
  // White and silver keeps its hue under a box's own colour, so a red box still reads as red.
  { name: 'PresentSilver', ribbon: [192, 197, 205], pitch: 0.15,
    tile: `<rect width="100" height="100" fill="#f4f5f7"/>${staggered(snowflake(23, '#c3cbd6', 4))}${dots('#c3cbd6')}` },
  { name: 'PresentRed', ribbon: [224, 170, 58], pitch: 0.15,
    tile: `<rect width="100" height="100" fill="#b3182a"/>${staggered(snowflake(23, '#fbeee6', 4))}${dots('#fbeee6')}` },
  { name: 'PresentGreen', ribbon: [198, 24, 38], pitch: 0.14,
    tile: `<rect width="100" height="100" fill="#17603a"/>${staggered(tree)}${dots('#f0bd45')}` },
  { name: 'PresentCandy', ribbon: [24, 118, 66], pitch: 0.1,
    tile: `<rect width="100" height="100" fill="#f8f3ec"/>
      ${[-100, 0, 100].map((x) => `<path d="M${x} 100 L${x + 100} 0 H${x + 140} L${x + 40} 100 Z" fill="#c81e2e"/>
        <path d="M${x + 65} 100 L${x + 165} 0 H${x + 173} L${x + 73} 100 Z" fill="#c81e2e"/>`).join('')}` },
]

async function raster(svg, w, h) {
  const { data } = await sharp(Buffer.from(svg)).resize(w, h).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  return { data, w, h }
}
// Rasterize each tile at the atlas's own density, so one tile pixel covers about one texel.
const TEXELS_PER_METRE = SIZE / 2 / (2 * HALF[0])
for (const paper of PAPERS) {
  const px = Math.round(paper.pitch * TEXELS_PER_METRE)
  paper.pixels = await raster(`<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="0 0 100 100">${paper.tile}</svg>`, px, px)
}

const TAG = { x: 0.2, z: 0.115, w: 0.062, h: 0.034, turn: -0.2 }
const tag = await raster(`<svg xmlns="http://www.w3.org/2000/svg" width="620" height="340">
  <path d="M90 6 H590 Q614 6 614 30 V310 Q614 334 590 334 H90 L6 220 V120 Z" fill="#f6ecd6" stroke="#b98f4a" stroke-width="12"/>
  <circle cx="66" cy="170" r="24" fill="#6d5230"/>
  <g font-family="Arial, Helvetica, sans-serif" font-weight="bold" font-size="84" fill="#5b1620">
    <text x="124" y="146">TO: BAY 02</text>
    <text x="124" y="256" font-size="66">FROM: SANTA</text>
  </g>
</svg>`, 212, 116)

// ---------------------------------------------------------------- rasterize the UV atlas

const N = SIZE * SIZE
const covered = new Uint8Array(N)
const posBuf = new Float32Array(N * 3)
const nrmBuf = new Float32Array(N * 3)
{
  const vite = await createServer({
    configFile: false,
    root: repo,
    logLevel: 'error',
    appType: 'custom',
    optimizeDeps: { noDiscovery: true },
  })
  let mesh
  try {
    mesh = (await vite.ssrLoadModule('/src/render/parts/cargoBoxMesh.ts')).cargoBoxMesh()
  } finally {
    await vite.close()
  }
  const { positions: P, normals: Q, uvs: T, indices: I } = mesh
  for (let t = 0; t < I.length; t += 3) {
    const ids = [I[t], I[t + 1], I[t + 2]]
    const px = ids.map((i) => T[i * 2] * SIZE - 0.5)
    const py = ids.map((i) => T[i * 2 + 1] * SIZE - 0.5)
    const area = (px[1] - px[0]) * (py[2] - py[0]) - (px[2] - px[0]) * (py[1] - py[0])
    if (Math.abs(area) < 1e-9) continue
    const x0 = Math.max(0, Math.floor(Math.min(...px)) - 1), x1 = Math.min(SIZE - 1, Math.ceil(Math.max(...px)) + 1)
    const y0 = Math.max(0, Math.floor(Math.min(...py)) - 1), y1 = Math.min(SIZE - 1, Math.ceil(Math.max(...py)) + 1)
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const w0 = ((px[1] - x) * (py[2] - y) - (px[2] - x) * (py[1] - y)) / area
        const w1 = ((px[2] - x) * (py[0] - y) - (px[0] - x) * (py[2] - y)) / area
        const w2 = 1 - w0 - w1
        const eps = -0.02 // slack, so island edges are fully covered
        if (w0 < eps || w1 < eps || w2 < eps) continue
        const k = y * SIZE + x
        covered[k] = 1
        for (let c = 0; c < 3; c++) {
          posBuf[k * 3 + c] = w0 * P[ids[0] * 3 + c] + w1 * P[ids[1] * 3 + c] + w2 * P[ids[2] * 3 + c]
          nrmBuf[k * 3 + c] = w0 * Q[ids[0] * 3 + c] + w1 * Q[ids[1] * 3 + c] + w2 * Q[ids[2] * 3 + c]
        }
      }
    }
  }
}

// ---------------------------------------------------------------- ribbon and bow

const RIBBON = 0.019 // half width
// Rings of loops from the bottom up: count, reach, half width, turn and height.
const RINGS = [
  { n: 8, reach: 0.092, half: 0.023, turn: Math.PI / 8, h: 0.8 },
  { n: 8, reach: 0.069, half: 0.02, turn: 0, h: 1.3 },
  { n: 6, reach: 0.045, half: 0.017, turn: Math.PI / 12, h: 1.8 },
]

/** The topmost loop over a point of the lid, `x` and `z` metres from the bow's centre: its height and shade. */
function bowAt(x, z) {
  const r = Math.hypot(x, z)
  if (r < 0.012) {
    const dome = Math.sqrt(1 - (r / 0.012) ** 2)
    return { h: 2.3 + 0.5 * dome, shade: 0.78 + 0.36 * dome }
  }
  const angle = Math.atan2(z, x)
  for (let i = RINGS.length - 1; i >= 0; i--) {
    const ring = RINGS[i], pitch = (2 * Math.PI) / ring.n
    const off = angle - ring.turn
    const da = off - Math.round(off / pitch) * pitch
    const u = (r * Math.cos(da)) / ring.reach
    if (u >= 1) continue
    // narrow where the loops are pinned, full at two thirds, round at the tip
    const tip = Math.sqrt(1 - Math.max(0, (u - 0.62) / 0.38) ** 2)
    const half = ring.half * tip * (0.4 + 0.6 * step(0, 0.6, u))
    const q = Math.abs(r * Math.sin(da)) / half
    if (q >= 1) continue
    const arch = Math.sin(Math.PI * Math.min(1, u * 0.92))
    const gloss = Math.exp(-(((u - 0.66) / 0.13) ** 2))
    return {
      h: ring.h + 0.75 * arch + 0.12 * (1 - q * q),
      shade: (0.5 + 0.42 * arch + 0.36 * gloss) * (1 - 0.34 * q ** 6) * (1 - 0.2 * Math.exp(-((q / 0.1) ** 2)) * (1 - u)),
    }
  }
  return null
}

const ribbonAt = (d) => ({
  h: 0.34,
  // satin sheen across the width, with a stitched edge
  shade: (0.9 + 0.2 * Math.exp(-(((d + 0.006) / 0.007) ** 2))) * (Math.abs(d) > RIBBON - 0.0022 ? 0.78 : 1),
})

// ---------------------------------------------------------------- shade each texel in box space

const height = new Float32Array(N)
const rough = new Float32Array(N)
const albedo = PAPERS.map(() => new Float32Array(N * 3))

for (let k = 0; k < N; k++) {
  if (!covered[k]) continue
  const nx = nrmBuf[k * 3], ny = nrmBuf[k * 3 + 1], nz = nrmBuf[k * 3 + 2]
  const X = posBuf[k * 3] * HALF[0], Y = posBuf[k * 3 + 1] * HALF[1], Z = posBuf[k * 3 + 2] * HALF[2]
  const ax = Math.abs(nx), ay = Math.abs(ny), az = Math.abs(nz)
  const axis = ax >= ay && ax >= az ? 0 : ay >= az ? 1 : 2
  const lid = axis === 1 && ny > 0
  // face coordinates in metres as seen from outside the box, s to the right and t up
  let s, t
  if (axis === 0) { s = nx > 0 ? -Z : Z; t = Y }
  else if (axis === 2) { s = nz > 0 ? X : -X; t = Y }
  else { s = X; t = ny > 0 ? -Z : Z }

  const crinkle = noise(X * 34 + 5, Y * 34, Z * 34) * 0.65 + noise(X * 90, Y * 90 + 9, Z * 90) * 0.35
  let shade = 0.97 + 0.06 * crinkle
  let h = 0.16 * crinkle
  let r = 0.42 + 0.08 * crinkle

  if (axis === 0) {
    // The paper folds in at both sides of an end, then the top flap comes down and the bottom flap closes over it.
    const reach = (0.2 - Math.abs(Z)) * 1.15 - 0.2
    const bottom = Math.min(reach, 0.03) - Y
    const top = Y - Math.max(-reach, -0.01)
    if (bottom > 0) h += 0.2
    else if (top > 0) { shade *= 0.97; h += 0.1 }
    else shade *= 0.93
    const crease = Math.max(step(0.0026, 0, Math.abs(bottom)), bottom > 0 ? 0 : step(0.0026, 0, Math.abs(top)))
    shade *= 1 - 0.3 * crease
    if (bottom < 0) shade *= 1 - 0.16 * step(-0.014, 0, bottom)
  } else if (axis === 1 && !lid) {
    // the sheet's two long edges meet under the box
    const seam = Z - 0.06
    if (seam > 0) h += 0.15
    shade *= 1 - 0.3 * step(0.0026, 0, Math.abs(seam)) - (seam < 0 ? 0.12 * step(-0.012, 0, seam) : 0)
  }

  // One ribbon runs round the length of the box and one round its girth. They cross under the bow.
  const along = axis === 2 ? Infinity : Math.abs(Z)
  const round = axis === 0 ? Infinity : Math.abs(X)
  const nearest = Math.min(along, round)
  let trim = null
  if (round < RIBBON) trim = ribbonAt(X)
  else if (along < RIBBON) {
    trim = ribbonAt(Z)
    if (axis === 1) trim.shade *= 1 - 0.25 * step(RIBBON + 0.007, RIBBON, round)
  } else shade *= 1 - 0.28 * step(RIBBON + 0.007, RIBBON, nearest)

  let card = null
  if (lid) {
    const bow = bowAt(X, Z)
    if (bow) trim = bow
    else {
      const under = 1 - 0.42 * step(0.108, 0.07, Math.hypot(X - 0.005, Z - 0.007))
      shade *= under
      if (trim) trim.shade *= under
      // the tag, turned a little, with a cord back to the bow
      const dx = X - TAG.x, dz = Z - TAG.z, c = Math.cos(TAG.turn), sn = Math.sin(TAG.turn)
      const u = dx * c + dz * sn, v = -dx * sn + dz * c
      if (Math.abs(u) < TAG.w && Math.abs(v) < TAG.h) {
        const px = Math.floor(((u / TAG.w + 1) / 2) * tag.w), py = Math.floor(((v / TAG.h + 1) / 2) * tag.h)
        const i = (py * tag.w + px) * 4
        if (tag.data[i + 3] > 127) card = [tag.data[i], tag.data[i + 1], tag.data[i + 2]]
      }
      if (!card) {
        const gap = Math.max(Math.abs(u) - TAG.w, Math.abs(v) - TAG.h)
        shade *= 1 - 0.26 * step(0.006, 0, gap)
        const hx = TAG.x - 0.051 * c, hz = TAG.z - 0.051 * sn
        const f = clamp((X * hx + Z * hz) / (hx * hx + hz * hz))
        if (Math.hypot(X - hx * f, Z - hz * f) < 0.0022) card = [232, 205, 140]
      }
    }
  }

  if (card) { h = 0.55; r = 0.75 }
  else if (trim) { h = trim.h; r = 0.3 }
  height[k] = h
  rough[k] = r
  PAPERS.forEach((paper, p) => {
    const out = albedo[p]
    if (card || trim) {
      const base = card ?? paper.ribbon, lit = card ? 1 : trim.shade
      for (let c = 0; c < 3; c++) out[k * 3 + c] = base[c] * lit
      return
    }
    const { data, w } = paper.pixels
    const wrap = (v) => Math.min(w - 1, Math.floor((v / paper.pitch - Math.floor(v / paper.pitch)) * w))
    const i = (wrap(-t) * w + wrap(s)) * 4
    for (let c = 0; c < 3; c++) out[k * 3 + c] = data[i + c] * shade
  })
}

// ---------------------------------------------------------------- pad the gutters

// Copy each island's edge texels outward so mipmaps and bilinear filtering never pull in gutter.
{
  const filled = covered.slice()
  let frontier = []
  for (let k = 0; k < N; k++) if (filled[k]) frontier.push(k)
  while (frontier.length) {
    const next = []
    for (const k of frontier) {
      const x = k % SIZE, y = (k / SIZE) | 0
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const ex = x + dx, ey = y + dy
        if (ex < 0 || ey < 0 || ex >= SIZE || ey >= SIZE) continue
        const j = ey * SIZE + ex
        if (filled[j]) continue
        filled[j] = 1
        for (const map of albedo) for (let c = 0; c < 3; c++) map[j * 3 + c] = map[k * 3 + c]
        height[j] = height[k]
        rough[j] = rough[k]
        next.push(j)
      }
    }
    frontier = next
  }
}

// ---------------------------------------------------------------- encode

const toByte = (v) => Math.max(0, Math.min(255, Math.round(v)))
const normalPx = Buffer.alloc(N * 3)
const roughPx = Buffer.alloc(N * 3)
const STRENGTH = 7 // height units per texel -> slope
for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    const k = y * SIZE + x
    // glTF tangent space: +X = +u (right), +Y = up in the image (toward row 0)
    const hx = height[y * SIZE + Math.min(SIZE - 1, x + 1)] - height[y * SIZE + Math.max(0, x - 1)]
    const hy = height[Math.min(SIZE - 1, y + 1) * SIZE + x] - height[Math.max(0, y - 1) * SIZE + x]
    const nx = -hx * STRENGTH * 0.5, ny = hy * STRENGTH * 0.5
    const len = Math.hypot(nx, ny, 1)
    normalPx[k * 3] = toByte(((nx / len) * 0.5 + 0.5) * 255)
    normalPx[k * 3 + 1] = toByte(((ny / len) * 0.5 + 0.5) * 255)
    normalPx[k * 3 + 2] = toByte(((1 / len) * 0.5 + 0.5) * 255)
    roughPx.fill(toByte(rough[k] * 255), k * 3, k * 3 + 3)
  }
}
// Lossless, like every source texture in public/: the production build re-encodes them (optimize-assets.mjs).
const maps = [
  ...PAPERS.map((paper, p) => [paper.name, Buffer.from(Uint8Array.from(albedo[p], toByte).buffer)]),
  ['PresentNormal', normalPx],
  ['PresentRoughness', roughPx],
]
if (PREVIEW) mkdirSync(PREVIEW, { recursive: true })
await Promise.all(maps.map(async ([name, px]) => {
  const image = sharp(px, { raw: { width: SIZE, height: SIZE, channels: 3 } })
  const file = join(TEXTURES, name + '.webp')
  const info = await image.clone().resize(OUTPUT_SIZE).webp({ lossless: true, effort: 6 }).toFile(file)
  console.log(`wrote ${file}: ${info.width}x${info.height}, ${info.size} B`)
  if (PREVIEW) await image.resize(1024).png().toFile(join(PREVIEW, name + '.png'))
}))
