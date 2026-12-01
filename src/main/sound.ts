import { readFile, stat } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import type { PickSoundResult, SoundDataResult } from '../shared/schemas/settings'

/** Maximum size allowed for a custom notification audio file (5 MB). */
export const MAX_SOUND_BYTES = 5 * 1024 * 1024

/** Allowed audio file extensions mapped to their MIME types. */
export const SOUND_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.webm': 'audio/webm',
  '.flac': 'audio/flac',
}

/** File dialog extension filter list (without leading dots, as Electron expects). */
export const SOUND_FILE_EXTENSIONS = Object.keys(SOUND_MIME_BY_EXT).map((ext) => ext.slice(1))

function mimeForPath(filePath: string): string | null {
  const ext = extname(filePath).toLowerCase()
  return SOUND_MIME_BY_EXT[ext] ?? null
}

async function statValidSoundFile(
  filePath: string,
): Promise<{ filename: string; mime: string } | null> {
  const mime = mimeForPath(filePath)
  if (mime === null) return null

  try {
    const info = await stat(filePath)
    if (!info.isFile() || info.size <= 0 || info.size > MAX_SOUND_BYTES) {
      return null
    }
    return { filename: basename(filePath), mime }
  } catch {
    return null
  }
}

/**
 * Validates that `filePath` is an existing, non-empty, <= 5 MB audio file with
 * a supported extension. Returns only `{ filename }` (never the full path).
 */
export async function validateSoundFile(filePath: string): Promise<PickSoundResult | null> {
  const checked = await statValidSoundFile(filePath)
  if (checked === null) return null
  return { filename: checked.filename }
}

/**
 * Reads a custom notification audio file and encodes it as a `data:` URI so the
 * renderer can play it without ever seeing the host filesystem path.
 */
export async function readSoundFile(filePath: string): Promise<SoundDataResult | null> {
  const checked = await statValidSoundFile(filePath)
  if (checked === null) return null

  try {
    const bytes = await readFile(filePath)
    if (bytes.byteLength <= 0 || bytes.byteLength > MAX_SOUND_BYTES) {
      return null
    }
    return {
      mime: checked.mime,
      dataUri: `data:${checked.mime};base64,${bytes.toString('base64')}`,
    }
  } catch {
    return null
  }
}
