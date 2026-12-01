/**
 * Renderer-side audio playback helpers (#14).
 *
 * Notifications always pass `silent: true` to the OS toast so audio playback is
 * controlled uniformly here and in the main process (`shell.beep()`).
 */

/** Plays a soft two-tone chime using Web Audio when available (used for UI preview). */
export function playSystemChime(): void {
  const Ctor =
    typeof window !== 'undefined'
      ? (window.AudioContext ??
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
      : undefined
  if (typeof Ctor !== 'function') return

  try {
    const context = new Ctor()
    const now = context.currentTime
    const notes = [880, 1174.66]

    notes.forEach((freq, index) => {
      const osc = context.createOscillator()
      const gain = context.createGain()
      const start = now + index * 0.09
      osc.type = 'sine'
      osc.frequency.setValueAtTime(freq, start)

      gain.gain.setValueAtTime(0.001, start)
      gain.gain.exponentialRampToValueAtTime(0.08, start + 0.02)
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.16)

      osc.connect(gain)
      gain.connect(context.destination)
      osc.start(start)
      osc.stop(start + 0.17)
    })

    setTimeout(() => {
      void context.close().catch(() => {})
    }, 500)
  } catch {
    // AudioContext may be blocked or absent in headless environments.
  }
}

/** Plays a `data:` URI audio clip. Returns `false` if playback fails. */
export async function playDataUri(dataUri: string): Promise<boolean> {
  if (typeof Audio !== 'function') return false
  try {
    const audio = new Audio(dataUri)
    await audio.play()
    return true
  } catch {
    return false
  }
}
