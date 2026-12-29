/**
 * The twelve functions `first-call.ts` asks about, so that an answer can be judged by calling them. Bundled
 * from tosijs-3d (b8e8d0cc5) and tosijs-ui (5f3d18634), both Apache-2.0, on 2026-12-29. Not kept up to date:
 * they are what the answers were about.
 */
// tosijs-3d/src/view-comfort.ts
var DEFAULT_VIEW_COMFORT = Object.freeze({
  fold: 50,
  sides: 0,
  top: -18,
  bottom: -10,
})
var VIEW_COMFORT_RANGE = { min: -25, max: 15 }
var VIEW_FOLD_RANGE = { min: 10, max: 90 }
var STORE_KEY = 'tosijs-3d:view-comfort/2'
var OLD_KEYS = ['tosijs-3d:view-comfort']
var DEG = Math.PI / 180
var KEYS = ['fold', 'sides', 'top', 'bottom']
var rangeOf = (k) => (k === 'fold' ? VIEW_FOLD_RANGE : VIEW_COMFORT_RANGE)
var valid = (v) => typeof v === 'number' && Number.isFinite(v)
var clampTo = (k, v) => Math.min(rangeOf(k).max, Math.max(rangeOf(k).min, v))
var chosenOf = (value) => {
  const v = value != null && typeof value === 'object' ? value : {}
  const out = {}
  for (const k of KEYS) {
    const n = v[k]
    if (valid(n)) out[k] = clampTo(k, n)
  }
  return out
}
function readViewComfort(value) {
  return { ...DEFAULT_VIEW_COMFORT, ...chosenOf(value) }
}
var storage = () => {
  try {
    return globalThis.localStorage ?? null
  } catch {
    return null
  }
}
var chosen = null
var current = null
function viewComfort() {
  if (current == null) {
    let stored
    try {
      for (const k of OLD_KEYS) storage()?.removeItem(k)
    } catch {
      // no storage: the default
    }
    try {
      stored = JSON.parse(storage()?.getItem(STORE_KEY) ?? 'null')
    } catch {
      stored = null
    }
    chosen = chosenOf(stored)
    current = readViewComfort(chosen)
  }
  return { ...current }
}
function comfortView(view, comfort = viewComfort()) {
  const LIMIT = 85
  const MIN_SPAN = 10
  const deg = (t) => Math.atan(t) / DEG
  const KEEP = 0.4
  const axis = (lo, hi, outLo, outHi) => {
    let a = Math.max(-LIMIT, deg(lo) - outLo)
    let b = Math.min(LIMIT, deg(hi) + outHi)
    if (deg(lo) < 0) a = Math.min(a, deg(lo) * KEEP)
    if (deg(hi) > 0) b = Math.max(b, deg(hi) * KEEP)
    if (b - a < MIN_SPAN) {
      const mid = Math.min(
        LIMIT - MIN_SPAN / 2,
        Math.max(-LIMIT + MIN_SPAN / 2, (a + b) / 2)
      )
      a = mid - MIN_SPAN / 2
      b = mid + MIN_SPAN / 2
    }
    return [Math.tan(a * DEG), Math.tan(b * DEG)]
  }
  const [left, right] = axis(
    view.left,
    view.right,
    comfort.sides,
    comfort.sides
  )
  const [bottom, top] = axis(view.bottom, view.top, comfort.bottom, comfort.top)
  return { left, right, bottom, top }
}
// tosijs-ui/src/doc-system/site/dev-auth.ts
function normalizeLinkToken(token) {
  return token
    .replace(/[\s-]/g, '')
    .toUpperCase()
    .replace(/5/g, 'S')
    .replace(/2/g, 'Z')
    .replace(/8/g, 'B')
    .replace(/6/g, 'G')
}
// tosijs-3d/src/allowed-url.ts
var usable = (base) => {
  if (typeof base !== 'string' || base === '') return null
  try {
    new URL('.', base)
    return base
  } catch {
    return null
  }
}
function pageBase() {
  const g = globalThis
  return usable(g.document?.baseURI ?? g.location?.href)
}
var OFF_PAGE = 'https://off-page.invalid'
var NO_PLACE = new Set(['data:', 'blob:', 'javascript:', 'about:'])
var siteOfUrl = (u) =>
  u.origin !== 'null'
    ? u.origin
    : NO_PLACE.has(u.protocol)
    ? null
    : `${u.protocol}//${u.host}`
var siteOf = (url) => {
  try {
    return siteOfUrl(new URL(url))
  } catch {
    return null
  }
}
function allowedUrl(url, origins = [], options = {}) {
  const base = options.base === undefined ? pageBase() : usable(options.base)
  let u
  try {
    u = new URL(url, base ?? `${OFF_PAGE}/`)
  } catch {
    return null
  }
  if (u.protocol === 'data:') return options.data === false ? null : u.href
  const trusted = origins.map(siteOf).filter((o) => o != null)
  const site = siteOfUrl(u)
  if (base == null) {
    if (u.origin === OFF_PAGE)
      return u.pathname.startsWith('//') ? null : u.pathname + u.search + u.hash
    return site != null && trusted.includes(site) ? u.href : null
  }
  const here = siteOf(base)
  return site != null && (site === here || trusted.includes(site))
    ? u.href
    : null
}
// tosijs-3d/src/xr-grab.ts
function sameViewer(a, b) {
  const near = 0.01 * Math.max(a.scale, b.scale)
  const turn = Math.abs(
    Math.atan2(Math.sin(a.yaw - b.yaw), Math.cos(a.yaw - b.yaw))
  )
  return (
    Math.hypot(
      a.position.x - b.position.x,
      a.position.y - b.position.y,
      a.position.z - b.position.z
    ) < near &&
    turn < 0.01 &&
    Math.abs(a.scale - b.scale) < near
  )
}
// tosijs-3d/src/rig-fit.ts
var SEGMENT_TO = {
  pelvis: 'spine_01',
  spine_01: 'spine_02',
  spine_02: 'spine_03',
  spine_03: 'neck_01',
  neck_01: 'Head',
}
for (const s of ['l', 'r']) {
  SEGMENT_TO[`clavicle_${s}`] = `upperarm_${s}`
  SEGMENT_TO[`upperarm_${s}`] = `lowerarm_${s}`
  SEGMENT_TO[`lowerarm_${s}`] = `hand_${s}`
  SEGMENT_TO[`hand_${s}`] = `middle_04_leaf_${s}`
  SEGMENT_TO[`thigh_${s}`] = `calf_${s}`
  SEGMENT_TO[`calf_${s}`] = `foot_${s}`
  SEGMENT_TO[`foot_${s}`] = `ball_${s}`
  SEGMENT_TO[`ball_${s}`] = `ball_leaf_${s}`
}

// tosijs-3d/src/rig-recipe.ts
function strandDirection(yawDeg, pitchDeg) {
  const y = (yawDeg * Math.PI) / 180
  const p = (pitchDeg * Math.PI) / 180
  const c = Math.cos(p)
  return { x: -Math.sin(y) * c, y: Math.sin(p), z: -Math.cos(y) * c }
}
// tosijs-3d/src/biome-chart.ts
var CHART_ZERO = 0.36
var CHART_SPAN = 0.8
function planetTemperature(chart) {
  return (chart - CHART_ZERO) / CHART_SPAN
}
// tosijs-3d/src/anchor-layout.ts
function anchorLength(v, of) {
  if (typeof v === 'number') return v
  return (parseFloat(v) / 100) * of
}
// tosijs-3d/src/color.ts
var clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v)
function wrapHue(h) {
  if (!Number.isFinite(h)) return 0
  const w = h % 360
  return w < 0 ? w + 360 : w
}
function hsvToRgb(c) {
  const h = wrapHue(c.h) / 60
  const s = clamp01(c.s)
  const v = clamp01(c.v)
  const i = Math.floor(h) % 6
  const f = h - Math.floor(h)
  const p = v * (1 - s)
  const q = v * (1 - f * s)
  const t = v * (1 - (1 - f) * s)
  const table = [
    [v, t, p],
    [q, v, p],
    [p, v, t],
    [p, q, v],
    [t, p, v],
    [v, p, q],
  ]
  const [r, g, b] = table[i]
  return { r, g, b, a: clamp01(c.a ?? 1) }
}

// tosijs-3d/src/key-layout.ts
function keyAt(rects, x, y) {
  for (const r of rects) {
    if (x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height)
      return r
  }
  return null
}
// tosijs-3d/src/scene-description.ts
var COMPASS = [
  'north',
  'north-east',
  'east',
  'south-east',
  'south',
  'south-west',
  'west',
  'north-west',
]
function compassWord(heading) {
  const i = Math.round((((heading % 360) + 360) % 360) / 45) % 8
  return COMPASS[i]
}
// tosijs-3d/src/camera-fit.ts
function fitDistance(desired, hit, options = {}) {
  const min = options.min ?? 0.6
  const margin = options.margin ?? 0.35
  if (!(hit > 0) || !Number.isFinite(hit)) return Math.max(min, desired)
  return Math.max(min, Math.min(desired, hit - margin))
}
// tosijs-3d/src/aim.ts
var DEFAULT_AIM_LIMITS = {
  yawFree: 45,
  yawMax: 90,
  pitchUp: 60,
  pitchDown: 75,
}
function wrapDeg(deg) {
  if (!Number.isFinite(deg)) return 0
  let d = ((deg + 180) % 360) - 180
  if (d <= -180) d += 360
  return d
}
var clampMag = (v, m) => {
  const a = Math.abs(m)
  return v < -a ? -a : v > a ? a : v
}
function clampAim2(aim, limits = DEFAULT_AIM_LIMITS) {
  const pitch = aim.pitchDeg
  return {
    yawDeg: clampMag(wrapDeg(aim.yawDeg), limits.yawMax),
    pitchDeg:
      pitch < -Math.abs(limits.pitchUp)
        ? -Math.abs(limits.pitchUp)
        : pitch > Math.abs(limits.pitchDown)
        ? Math.abs(limits.pitchDown)
        : pitch,
  }
}
function stepAim(current, target, dt, options = {}) {
  const limits = options.limits ?? DEFAULT_AIM_LIMITS
  if (!(dt > 0)) return clampAim2(current, limits)
  const step = Math.abs(options.slewDeg ?? 360) * dt
  const dyaw = clampMag(wrapDeg(target.yawDeg - current.yawDeg), step)
  const dpitch = clampMag(target.pitchDeg - current.pitchDeg, step)
  return clampAim2(
    {
      yawDeg: current.yawDeg + dyaw,
      pitchDeg: current.pitchDeg + dpitch,
    },
    limits
  )
}
export {
  allowedUrl,
  anchorLength,
  comfortView,
  compassWord,
  fitDistance,
  hsvToRgb,
  keyAt,
  normalizeLinkToken,
  planetTemperature,
  sameViewer,
  stepAim,
  strandDirection,
}
