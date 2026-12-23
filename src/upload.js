import { bytesToHex } from 'nostr-tools/utils'

export const DEFAULT_SERVERS = ['https://blossom.primal.net', 'https://blossom.nostr.build']
export const MAX_BYTES = 20 * 1024 * 1024
export const CLEANED = ['image/jpeg', 'image/png', 'image/webp']

// Redrawing a picture drops its EXIF data, including GPS location.
async function clean(file) {
  if (!CLEANED.includes(file.type)) return file
  const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' })
  const canvas = document.createElement('canvas')
  canvas.width = bitmap.width
  canvas.height = bitmap.height
  canvas.getContext('2d').drawImage(bitmap, 0, 0)
  bitmap.close()
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, file.type, 0.92))
  if (!blob) throw new Error('could not prepare ' + file.name)
  return blob
}

export async function upload(file, servers, sign) {
  const blob = await clean(file)
  const type = blob.type || 'application/octet-stream'
  const sha = bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())))
  let problem = 'no media server'
  for (const server of servers) {
    const now = Math.floor(Date.now() / 1000)
    const auth = await sign({
      kind: 24242, content: 'Upload file', created_at: now,
      tags: [['t', 'upload'], ['x', sha], ['expiration', String(now + 600)], ['server', new URL(server).hostname]],
    })
    const token = btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(auth))))
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    try {
      const res = await fetch(new URL('/upload', server), {
        method: 'PUT', body: blob, referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(120000),
        headers: { Authorization: 'Nostr ' + token, 'Content-Type': type, 'X-SHA-256': sha },
      })
      if (!res.ok) throw new Error(res.headers.get('x-reason') || 'error ' + res.status)
      const info = await res.json()
      if (!/^https:\/\/\S+$/.test(info.url) || info.sha256 !== sha) throw new Error('unexpected answer')
      return { url: info.url, tag: ['imeta', 'url ' + info.url, 'm ' + type, 'x ' + sha, 'size ' + blob.size] }
    } catch (err) {
      problem = `${new URL(server).hostname}: ${err.message}`
    }
  }
  throw new Error('upload failed (' + problem.slice(0, 200) + ')')
}
