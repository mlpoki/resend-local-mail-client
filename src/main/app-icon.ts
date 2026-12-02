import { deflateSync } from 'node:zlib'

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[n] = c >>> 0
  }
  return table
})()

function crc32(bytes: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < bytes.length; i += 1) {
    c = (CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8)) >>> 0
  }
  return (c ^ 0xffffffff) >>> 0
}

function makeChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, 'ascii')
  const lengthBytes = Buffer.allocUnsafe(4)
  lengthBytes.writeUInt32BE(data.length, 0)
  const crcInput = Buffer.concat([typeBytes, data])
  const crcBytes = Buffer.allocUnsafe(4)
  crcBytes.writeUInt32BE(crc32(crcInput), 0)
  return Buffer.concat([lengthBytes, crcInput, crcBytes])
}

function encodeRgbaPng(width: number, height: number, rgba: Uint8Array): Buffer {
  const ihdr = Buffer.allocUnsafe(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  ihdr[10] = 0 // compression
  ihdr[11] = 0 // filter
  ihdr[12] = 0 // interlace

  const stride = width * 4
  const raw = Buffer.allocUnsafe((stride + 1) * height)
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1)
    raw[rowStart] = 0 // filter type 0
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), rowStart + 1)
  }

  const compressed = deflateSync(raw, { level: 9 })
  return Buffer.concat([
    PNG_SIGNATURE,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ])
}

/** Signed distance to a rounded rectangle centered at (cx, cy) with half-extents (hx, hy) and radius r. */
function sdRoundedRect(px: number, py: number, cx: number, cy: number, hx: number, hy: number, r: number): number {
  const dx = Math.abs(px - cx) - (hx - r)
  const dy = Math.abs(py - cy) - (hy - r)
  const ox = Math.max(dx, 0)
  const oy = Math.max(dy, 0)
  return Math.hypot(ox, oy) + Math.min(Math.max(dx, dy), 0) - r
}

/** Distance from point (px, py) to segment (x1, y1)-(x2, y2). */
function distSegment(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const vx = x2 - x1
  const vy = y2 - y1
  const lenSq = vx * vx + vy * vy
  if (lenSq === 0) return Math.hypot(px - x1, py - y1)
  const t = Math.max(0, Math.min(1, ((px - x1) * vx + (py - y1) * vy) / lenSq))
  return Math.hypot(px - (x1 + t * vx), py - (y1 + t * vy))
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v))
}

/**
 * Samples the Resend Local Mail rounded-blue envelope logo in normalized [0, 1]^2 coordinates.
 * Visual matches the front-end AppIcon `mail` envelope inside a `#0b57d0 -> #1a73e8` rounded square.
 */
function sampleLogo(u: number, v: number, pixelWidth: number): [number, number, number, number] {
  const aa = Math.max(pixelWidth * 1.15, 1 / 256)
  // Rounded tile covers [0.04, 0.96] with corner radius 0.22
  const bgDist = sdRoundedRect(u, v, 0.5, 0.5, 0.46, 0.46, 0.22)
  const bgAlpha = clamp01(0.5 - bgDist / aa)
  if (bgAlpha <= 0) return [0, 0, 0, 0]

  // Gradient from #0b57d0 (11, 87, 208) top-left to #1a73e8 (26, 115, 232) bottom-right
  const grad = clamp01(0.5 * u + 0.5 * v)
  const bgR = 11 + (26 - 11) * grad
  const bgG = 87 + (115 - 87) * grad
  const bgB = 208 + (232 - 208) * grad

  // Envelope outline in normalized coords (matching 24x24 viewBox M3 5h18v14H3z M3 6l9 7 9-7, scaled to center)
  // Map [0, 1] -> [0, 24] with slight inner padding so strokes sit comfortably inside the rounded tile.
  const scale = 28
  const gx = 12 + (u - 0.5) * scale
  const gy = 12 + (v - 0.5) * scale
  const strokeHalf = 0.98

  // Outer envelope box: x in [3.5, 20.5], y in [5.5, 18.5], slight corner rounding 1.2
  const envDist = Math.abs(sdRoundedRect(gx, gy, 12, 12, 8.5, 6.5, 1.2))
  // V-flap: (3.8, 6.8) -> (12, 13.0) -> (20.2, 6.8)
  const flapDist = Math.min(
    distSegment(gx, gy, 3.8, 6.8, 12, 13.0),
    distSegment(gx, gy, 12, 13.0, 20.2, 6.8),
  )
  const strokeDist = Math.min(envDist, flapDist) - strokeHalf
  const strokeAa = Math.max(pixelWidth * scale * 1.15, 0.14)
  const fgAlpha = clamp01(0.5 - strokeDist / strokeAa)

  const outR = bgR * (1 - fgAlpha) + 255 * fgAlpha
  const outG = bgG * (1 - fgAlpha) + 255 * fgAlpha
  const outB = bgB * (1 - fgAlpha) + 255 * fgAlpha
  return [outR, outG, outB, bgAlpha]
}

const iconPngCache = new Map<number, Buffer>()

/**
 * Generates an anti-aliased RGBA PNG of the Resend Local Mail rounded blue envelope icon.
 * Cached by pixel size so repeated reads during startup/tray creation are free.
 */
export function createAppIconPng(size: number): Buffer {
  if (!Number.isInteger(size) || size <= 0) {
    throw new RangeError(`Invalid app icon size: ${String(size)}`)
  }
  const cached = iconPngCache.get(size)
  if (cached !== undefined) return cached

  const rgba = new Uint8Array(size * size * 4)
  const pixelWidth = 1 / size

  for (let y = 0; y < size; y += 1) {
    const v = (y + 0.5) / size
    for (let x = 0; x < size; x += 1) {
      const u = (x + 0.5) / size
      const [sr, sg, sb, sa] = sampleLogo(u, v, pixelWidth)
      const idx = (y * size + x) * 4
      if (sa <= 0) {
        rgba[idx] = 0
        rgba[idx + 1] = 0
        rgba[idx + 2] = 0
        rgba[idx + 3] = 0
      } else {
        rgba[idx] = Math.round(sr)
        rgba[idx + 1] = Math.round(sg)
        rgba[idx + 2] = Math.round(sb)
        rgba[idx + 3] = Math.round(sa * 255)
      }
    }
  }

  const png = encodeRgbaPng(size, size, rgba)
  iconPngCache.set(size, png)
  return png
}

/** 32x32 PNG data URL used by the Windows system tray. */
export const APP_TRAY_ICON_DATA_URL = `data:image/png;base64,${createAppIconPng(32).toString('base64')}`
