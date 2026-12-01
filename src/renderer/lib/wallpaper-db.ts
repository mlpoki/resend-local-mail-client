const STORE = 'wallpapers'
const CURRENT = 'current'
const MAX_BYTES = 2_000_000

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('resend-mail-appearance', 1)
    request.onupgradeneeded = () => request.result.createObjectStore(STORE)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export async function readWallpaper(): Promise<string | null> {
  if (typeof indexedDB === 'undefined') return null
  const db = await openDatabase()
  try {
    return await new Promise((resolve, reject) => {
      const request = db.transaction(STORE).objectStore(STORE).get(CURRENT)
      request.onsuccess = () => {
        const value: unknown = request.result
        resolve(
          typeof value === 'string' && value.length < MAX_BYTES &&
            /^data:image\/jpeg;base64,[a-z0-9+/]+=*$/i.test(value)
            ? value
            : null,
        )
      }
      request.onerror = () => reject(request.error)
    })
  } finally {
    db.close()
  }
}

export async function writeWallpaper(dataUri: string | null): Promise<void> {
  if (typeof indexedDB === 'undefined') throw new Error('无法使用本地图片存储。')
  const db = await openDatabase()
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(STORE, 'readwrite')
      const store = transaction.objectStore(STORE)
      if (dataUri === null) store.delete(CURRENT)
      else store.put(dataUri, CURRENT)
      transaction.oncomplete = () => resolve()
      transaction.onabort = () => reject(transaction.error)
    })
  } finally {
    db.close()
  }
}

export async function compressWallpaper(file: File): Promise<string> {
  if (file.type && !file.type.startsWith('image/')) throw new Error('请选择图片文件。')
  // The renderer CSP permits data: images. Decode locally, then persist only the re-encoded JPEG.
  const source = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
  const image = new Image()
  image.src = source
  await image.decode()

  const canvas = document.createElement('canvas')
  const context = canvas.getContext('2d', { alpha: false })
  if (context === null) throw new Error('无法压缩此图片。')

  let scale = Math.min(1, 1920 / Math.max(image.naturalWidth, image.naturalHeight))
  while (true) {
    canvas.width = Math.max(1, Math.floor(image.naturalWidth * scale))
    canvas.height = Math.max(1, Math.floor(image.naturalHeight * scale))
    context.fillStyle = '#ffffff'
    context.fillRect(0, 0, canvas.width, canvas.height)
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    const result = canvas.toDataURL('image/jpeg', 0.85)
    if (/^data:image\/jpeg;base64,/.test(result) && result.length < MAX_BYTES) return result
    if (Math.max(canvas.width, canvas.height) === 1) throw new Error('无法压缩此图片。')
    scale *= 0.75
  }
}
