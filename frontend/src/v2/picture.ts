/** Кадр берём не с нуля: ролики часто начинаются с чёрного. */
const FRAME_SECOND = 5
const LOAD_TIMEOUT_MS = 20_000

export class PictureTimeout extends Error {}

type Use<T> = (picture: CanvasImageSource, width: number, height: number) => Promise<T>

/** Открывает картинку или кадр ролика и отдаёт в `use`. После этого источник закрывается. */
export async function withPicture<T>(url: string, isImage: boolean, use: Use<T>): Promise<T> {
    const element = isImage ? new Image() : document.createElement('video')
    let timer: ReturnType<typeof setTimeout> | undefined

    try {
        await new Promise<void>((resolve, reject) => {
            timer = setTimeout(() => reject(new PictureTimeout('картинка не открылась')), LOAD_TIMEOUT_MS)
            element.onerror = () => reject(new Error('картинка не открылась'))
            if (element instanceof HTMLVideoElement) {
                element.muted = true
                element.preload = 'metadata'
                element.onloadedmetadata = () => {
                    const { duration } = element

                    element.currentTime = Number.isFinite(duration) ? Math.min(FRAME_SECOND, duration / 2) : 0
                }
                element.onseeked = () => resolve()
            } else element.onload = () => resolve()
            element.src = url
        })
        if (element instanceof HTMLVideoElement) return await use(element, element.videoWidth, element.videoHeight)
        return await use(element, element.naturalWidth, element.naturalHeight)
    } finally {
        clearTimeout(timer)
        element.onerror = element.onload = null
        // Без этого браузер продолжил бы качать файл.
        if (element instanceof HTMLVideoElement) {
            element.onloadedmetadata = element.onseeked = null
            element.removeAttribute('src')
            element.load()
        }
    }
}

type Draw = (canvas: CanvasRenderingContext2D) => void

export function toJpeg(width: number, height: number, draw: Draw, quality = 0.75) {
    return toBlob(width, height, draw, 'image/jpeg', quality)
}

/** Прозрачные места остаются прозрачными. */
export function toPng(width: number, height: number, draw: Draw) {
    return toBlob(width, height, draw, 'image/png')
}

function toBlob(width: number, height: number, draw: Draw, type: string, quality?: number) {
    const canvas = document.createElement('canvas')

    canvas.width = width
    canvas.height = height
    draw(canvas.getContext('2d')!)
    return new Promise<Blob>((resolve, reject) =>
        canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('картинка не нарисована'))), type, quality),
    )
}
