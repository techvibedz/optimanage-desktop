import { useEffect, useState } from 'react'

// The shop logo is stored at upload resolution (up to 2MB) but printed at
// ~11mm, twice per slip. Sending the full-size bitmap to the printer driver
// is pure spool payload on low-end PCs. 320px on the long side is ~740dpi at
// 11mm — still sharper than any receipt/office printer can resolve.
const MAX_PRINT_LOGO_PX = 320

const cache = new Map<string, string>()
const pending = new Map<string, Promise<string>>()

function downscale(src: string): Promise<string> {
  const done = cache.get(src)
  if (done) return Promise.resolve(done)
  const inFlight = pending.get(src)
  if (inFlight) return inFlight

  const job = new Promise<string>((resolve) => {
    const img = new Image()
    img.onload = () => {
      try {
        const w = img.naturalWidth
        const h = img.naturalHeight
        const longest = Math.max(w, h)
        if (!w || !h || longest <= MAX_PRINT_LOGO_PX) return resolve(src)
        const k = MAX_PRINT_LOGO_PX / longest
        const canvas = document.createElement('canvas')
        canvas.width = Math.max(1, Math.round(w * k))
        canvas.height = Math.max(1, Math.round(h * k))
        const ctx = canvas.getContext('2d')
        if (!ctx) return resolve(src)
        ctx.imageSmoothingEnabled = true
        ctx.imageSmoothingQuality = 'high'
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
        resolve(canvas.toDataURL('image/png')) // PNG keeps logo transparency
      } catch {
        resolve(src) // e.g. tainted canvas — fall back to the original
      }
    }
    img.onerror = () => resolve(src)
    img.src = src
  }).then((out) => {
    cache.set(src, out)
    pending.delete(src)
    return out
  })
  pending.set(src, job)
  return job
}

/** Start downscaling ahead of time (e.g. when settings load) so the first print doesn't wait. */
export function warmPrintLogo(src?: string) {
  if (src) downscale(src).catch(() => {})
}

/** Print-sized version of the logo; returns the original until the small copy is ready. */
export function usePrintLogo(src?: string): string | undefined {
  const [out, setOut] = useState(() => (src ? cache.get(src) ?? src : src))
  useEffect(() => {
    if (!src) { setOut(src); return }
    let alive = true
    setOut(cache.get(src) ?? src)
    downscale(src).then((small) => { if (alive) setOut(small) })
    return () => { alive = false }
  }, [src])
  return out
}
