import { mkdirSync, writeFileSync } from 'node:fs'
import { createAppIconPng } from '../src/main/app-icon'

const sizes = [16, 20, 24, 32, 40, 48, 64, 256]
const images = sizes.map(createAppIconPng)

// ICO header followed by one 16-byte directory entry per PNG image.
const directory = Buffer.alloc(6 + sizes.length * 16)
directory.writeUInt16LE(1, 2) // ICO (not CUR)
directory.writeUInt16LE(sizes.length, 4)
let imageOffset = directory.length
for (const [index, size] of sizes.entries()) {
  const image = images[index]!
  const entry = 6 + index * 16
  const dimension = size === 256 ? 0 : size
  directory[entry] = dimension
  directory[entry + 1] = dimension
  directory.writeUInt16LE(1, entry + 4) // colour planes
  directory.writeUInt16LE(32, entry + 6) // bits per pixel
  directory.writeUInt32LE(image.length, entry + 8)
  directory.writeUInt32LE(imageOffset, entry + 12)
  imageOffset += image.length
}

mkdirSync('build', { recursive: true })
writeFileSync('build/icon.ico', Buffer.concat([directory, ...images]))
