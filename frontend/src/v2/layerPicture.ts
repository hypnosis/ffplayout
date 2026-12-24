import {
    LAYER_COLORS,
    inkOn,
    type LayerLine,
    type LayerLook,
    layerTitle,
    type LineTip,
    overlayName,
    type PlateKind,
    plateOf,
} from './layers.ts'
import { toPng, withPicture } from './picture.ts'
import { sha256 } from './sha256.ts'

/** В ширине кадра столько единиц: в них заданы толщина линии и её наконечники. */
export const FRAME_UNITS = 160

const MAX_SIDE = 8192
/** Сервер держит картинку в памяти и не принимает больше 64 МБ, это четыре байта на точку. */
const MAX_PIXELS = 16_000_000
const MAX_FILE_BYTES = 16 * 1024 ** 2

const FONT = `-apple-system, BlinkMacSystemFont, 'SF Pro Text', Inter, 'Segoe UI', sans-serif`
/** Ширина слоя с текстом в процентах кадра больше размера букв во столько раз. */
const LETTER_SHARE = 8
// Отступы, скругление и высота строки в долях размера букв.
const PAD_X = 0.6
const PAD_Y = 0.35
const RADIUS = 0.25
const LINE_HEIGHT = 1.15
const MEASURE_PIXELS = 100

export type Size = readonly [number, number]

/** Место на кадре эфира в пикселях, стороны чётные. */
export interface LayerBox {
    position: [number, number]
    size: [number, number]
}

export interface LayerDrawing extends LayerBox {
    /** PNG с прозрачностью и именем из `overlayName`. `null` — подходит сам файл `look.picture`. */
    file: File | null
}

/** Открытая картинка из «Медиа» и её размер в пикселях. */
export interface Picture {
    image: CanvasImageSource
    width: number
    height: number
}

/** Слой, готовый к рисованию: и в карточке, и в файле для эфира. */
export interface Sketch extends LayerBox {
    /** Рисует слой на холсте размером `size`. */
    paint: (context: CanvasRenderingContext2D) => void
}

interface Point {
    x: number
    y: number
}

/** Линия в пикселях кадра эфира. */
export interface LineParts {
    from: Point
    to: Point
    width: number
    round: boolean
    arrows: Point[][]
    dots: (Point & { radius: number })[]
}

// Геометрия

const even = (value: number) => Math.round(value / 2) * 2 + 0
const evenSide = (value: number) => Math.min(MAX_SIDE, Math.max(2, even(value)))

/** Во сколько раз уменьшить картинку, чтобы сервер её принял. */
function limitScale(width: number, height: number) {
    return Math.min(1, MAX_SIDE / width, MAX_SIDE / height, Math.sqrt(MAX_PIXELS / (width * height)))
}

/** Прямоугольник слоя с левым верхним углом в `look`. */
function boxAt({ x, y }: LayerLook, canvas: Size, width: number, height: number): LayerBox {
    const scale = limitScale(width, height)

    return {
        position: [even((x / 100) * canvas[0]), even((y / 100) * canvas[1])],
        size: [evenSide(width * scale), evenSide(height * scale)],
    }
}

export function pictureBox(look: LayerLook, canvas: Size, { width, height }: Pick<Picture, 'width' | 'height'>) {
    const wide = (look.w / 100) * canvas[0]

    return boxAt(look, canvas, wide, (wide * height) / width)
}

/** Поле сверху и снизу у картинки, которую подогнали под высоту кадра, проценты. */
const FIT_MARGIN = 8

/**
 * Картинка, которая не помещается в кадр по высоте, становится меньше. `box` — где она сейчас, `before` — высота
 * прежней картинки на этом месте: если новая не выше, она остаётся как есть.
 */
export function fitHeight(look: LayerLook, { position, size }: LayerBox, canvas: Size, before = 0): LayerLook {
    const height = 100 - 2 * FIT_MARGIN
    const tall = (size[1] / canvas[1]) * 100
    if (size[1] <= before || tall <= height || position[1] + size[1] <= canvas[1]) return look

    return { ...look, y: FIT_MARGIN, w: ((size[0] / canvas[0]) * 100 * height) / tall }
}

/** Прямоугольник или круг. Круг остаётся круглым на кадре любой формы. */
export function shapeBox(look: LayerLook, canvas: Size) {
    const wide = (look.w / 100) * canvas[0]

    return boxAt(look, canvas, wide, look.shape === 'circle' ? wide : (look.h / 100) * canvas[1])
}

/** Место текста вместе с фигурой под ним. `length` — ширина строки в долях размера букв. */
export function textBox(look: LayerLook, canvas: Size, length: number) {
    const letters = (look.w / LETTER_SHARE / 100) * canvas[0]
    const isRound = plateOf(look) === 'circle'
    // Строка вписана в круг углами.
    const across = Math.hypot(length, LINE_HEIGHT) + 2 * PAD_Y
    const width = letters * (isRound ? across : length + 2 * PAD_X)
    const height = letters * (isRound ? across : LINE_HEIGHT + 2 * PAD_Y)

    return { ...boxAt(look, canvas, width, height), letters: letters * limitScale(width, height) }
}

/** Меняет фигуру под текстом. Буквы остаются на месте, а круг, если помещается, — внутри кадра. */
export function replate(look: LayerLook, plate: PlateKind, canvas: Size, length: number): LayerLook {
    const next = { ...look, plate }
    const before = textBox(look, canvas, length)
    const after = textBox(next, canvas, length)
    const place = (axis: 0 | 1) => {
        const start = before.position[axis] + (before.size[axis] - after.size[axis]) / 2
        const inside = Math.max(0, Math.min(start, canvas[axis] - after.size[axis]))

        return ((plate === 'circle' ? inside : start) / canvas[axis]) * 100
    }

    return before.size[1] === after.size[1] ? next : { ...next, x: place(0), y: place(1) }
}

export function lineParts(line: LayerLine, canvas: Size): LineParts {
    const unit = canvas[0] / FRAME_UNITS
    const start = { x: (line.x1 / 100) * canvas[0], y: (line.y1 / 100) * canvas[1] }
    const end = { x: (line.x2 / 100) * canvas[0], y: (line.y2 / 100) * canvas[1] }
    const length = Math.hypot(end.x - start.x, end.y - start.y) || 0.01 * unit
    const u = (end.x - start.x) / length
    const v = (end.y - start.y) / length
    const width = line.width * unit
    const tipLength = Math.min(width * 3.6 + 1.5 * unit, length * 0.45)
    const tipHalf = tipLength * 0.55
    const parts: LineParts = {
        from: start,
        to: end,
        width,
        round: line.start === 'none' && line.end === 'none',
        arrows: [],
        dots: [],
    }
    /** `way` — куда смотрит наконечник: 1 вдоль линии, -1 против. Возвращает, где под ним кончается сама линия. */
    const addTip = (tip: LineTip, { x, y }: Point, way: 1 | -1): Point => {
        if (tip === 'dot') parts.dots.push({ x, y, radius: width * 1.3 + 0.9 * unit })
        if (tip !== 'arrow') return { x, y }
        const base = { x: x - way * u * tipLength, y: y - way * v * tipLength }

        parts.arrows.push([
            { x, y },
            { x: base.x - v * tipHalf, y: base.y + u * tipHalf },
            { x: base.x + v * tipHalf, y: base.y - u * tipHalf },
        ])
        return { x: x - way * u * tipLength * 0.8, y: y - way * v * tipLength * 0.8 }
    }

    parts.from = addTip(line.start, start, -1)
    parts.to = addTip(line.end, end, 1)
    return parts
}

/** Прямоугольник, в который линия помещается вместе с наконечниками. */
export function lineBox({ from, to, width, arrows, dots }: LineParts): LayerBox {
    const spots = [
        ...[from, to].map((point) => ({ ...point, radius: width / 2 })),
        ...arrows.flat().map((point) => ({ ...point, radius: 0 })),
        ...dots,
    ]
    const down = (value: number) => Math.floor(value / 2) * 2 + 0
    const up = (value: number) => Math.ceil(value / 2) * 2
    const left = down(Math.min(...spots.map(({ x, radius }) => x - radius)))
    const top = down(Math.min(...spots.map(({ y, radius }) => y - radius)))
    const right = up(Math.max(...spots.map(({ x, radius }) => x + radius)))
    const bottom = up(Math.max(...spots.map(({ y, radius }) => y + radius)))

    return { position: [left, top], size: [evenSide(right - left), evenSide(bottom - top)] }
}

// Отрисовка

let ruler: CanvasRenderingContext2D | null = null

const fontOf = (pixels: number) => `700 ${pixels}px ${FONT}`
const colorOf = ({ color }: LayerLook) => color ?? LAYER_COLORS[0].value

/** Без этого первая надпись нарисовалась бы запасным шрифтом. */
export async function loadLayerFont() {
    await document.fonts.load(fontOf(MEASURE_PIXELS))
}

function textLength(text: string) {
    ruler ??= document.createElement('canvas').getContext('2d')!
    ruler.font = fontOf(MEASURE_PIXELS)
    return ruler.measureText(text).width / MEASURE_PIXELS
}

export const withPlate = (look: LayerLook, plate: PlateKind, canvas: Size) =>
    replate(look, plate, canvas, textLength(layerTitle(look)))

function sketchText(look: LayerLook, canvas: Size): Sketch {
    const text = layerTitle(look)
    const plate = plateOf(look)
    const { letters, position, size } = textBox(look, canvas, textLength(text))

    return {
        position,
        size,
        paint(context) {
            context.fillStyle = colorOf(look)
            if (plate !== 'none') {
                context.beginPath()
                context.roundRect(0, 0, ...size, plate === 'circle' ? size[0] / 2 : letters * RADIUS)
                context.fill()
                context.fillStyle = inkOn(look.color)
            }
            context.font = fontOf(letters)
            context.textAlign = 'center'
            const { fontBoundingBoxAscent: above, fontBoundingBoxDescent: below } = context.measureText(text)

            context.fillText(text, size[0] / 2, (size[1] + above - below) / 2)
        },
    }
}

function sketchLine(look: LayerLook, line: LayerLine, canvas: Size): Sketch {
    const parts = lineParts(line, canvas)
    const { position, size } = lineBox(parts)

    return {
        position,
        size,
        paint(context) {
            context.translate(-position[0], -position[1])
            context.strokeStyle = context.fillStyle = colorOf(look)
            context.lineWidth = parts.width
            context.lineCap = parts.round ? 'round' : 'butt'
            context.beginPath()
            context.moveTo(parts.from.x, parts.from.y)
            context.lineTo(parts.to.x, parts.to.y)
            context.stroke()
            for (const [first, ...rest] of parts.arrows) {
                context.beginPath()
                context.moveTo(first!.x, first!.y)
                for (const { x, y } of rest) context.lineTo(x, y)
                context.fill()
            }
            for (const { x, y, radius } of parts.dots) {
                context.beginPath()
                context.arc(x, y, radius, 0, 2 * Math.PI)
                context.fill()
            }
        },
    }
}

function sketchShape(look: LayerLook, canvas: Size): Sketch {
    if (look.shape === 'line' && look.line) return sketchLine(look, look.line, canvas)
    const { position, size } = shapeBox(look, canvas)
    const [width, height] = size

    return {
        position,
        size,
        paint(context) {
            context.fillStyle = colorOf(look)
            context.beginPath()
            if (look.shape === 'circle') {
                context.ellipse(width / 2, height / 2, width / 2, height / 2, 0, 0, 2 * Math.PI)
            } else context.rect(0, 0, width, height)
            context.fill()
        },
    }
}

/** Слой на кадре размером `canvas`. Графике нужна открытая картинка, без неё — `null`. Шрифт уже загружен. */
export function sketchLayer(look: LayerLook, canvas: Size, picture: Picture | null): Sketch | null {
    if (look.kind === 'text') return sketchText(look, canvas)
    if (look.kind === 'shape') return sketchShape(look, canvas)
    if (!picture) return null
    const { position, size } = pictureBox(look, canvas, picture)

    return { position, size, paint: (context) => context.drawImage(picture.image, 0, 0, ...size) }
}

// Файл

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const PNG_DEPTH = 24
/** Анимацию сервер не открывает, а поворот из EXIF не учитывает. */
const UNFIT_CHUNKS = ['acTL', 'eXIf']

/** Файл — PNG, который сервер откроет сам. */
export function isServerPng(bytes: Uint8Array) {
    if (bytes.length > MAX_FILE_BYTES || !PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)) return false
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    if (bytes.length <= PNG_DEPTH || bytes[PNG_DEPTH]! > 8) return false
    if (limitScale(view.getUint32(16), view.getUint32(20)) < 1) return false

    for (let at = PNG_SIGNATURE.length; at + 8 <= bytes.length; at += view.getUint32(at) + 12) {
        const chunk = String.fromCharCode(...bytes.subarray(at + 4, at + 8))
        if (UNFIT_CHUNKS.includes(chunk)) return false
        if (chunk === 'IDAT') return true
    }
    return false
}

async function toFile({ size, paint }: Sketch) {
    const image = await toPng(...size, paint)
    if (image.size > MAX_FILE_BYTES) throw new Error('картинка слишком большая, уменьшите её на кадре')
    const print = await sha256(new Uint8Array(await image.arrayBuffer()))

    return new File([image], overlayName(print), { type: image.type })
}

/** Файла картинки больше нет в «Медиа». */
export class PictureGone extends Error {
    constructor(name: string) {
        super(`файла «${name}» больше нет на сервере`)
    }
}

async function drawPicture(
    look: LayerLook,
    canvas: Size,
    open: (path: string) => Promise<string>,
): Promise<LayerDrawing> {
    if (!look.picture) throw new Error('картинка не выбрана')
    const { path, name } = look.picture
    const answer = await fetch(await open(path))
    if (answer.status === 404) throw new PictureGone(name)
    if (!answer.ok) throw new Error(`картинка «${name}» не открылась`)
    const source = await answer.blob()
    const bytes = new Uint8Array(await source.arrayBuffer())
    const url = URL.createObjectURL(source)

    try {
        return await withPicture(url, true, async (image, width, height) => {
            const sketch = sketchLayer(look, canvas, { image, width, height })!
            const { position, size } = sketch

            return { position, size, file: isServerPng(bytes) ? null : await toFile(sketch) }
        })
    } finally {
        URL.revokeObjectURL(url)
    }
}

/** Рисует слой для эфира. `open` даёт адрес файла из «Медиа», который браузер может открыть. */
export async function drawLayer(
    look: LayerLook,
    canvas: Size,
    open: (path: string) => Promise<string>,
): Promise<LayerDrawing> {
    if (look.kind === 'graphic') return drawPicture(look, canvas, open)
    await loadLayerFont()
    const sketch = sketchLayer(look, canvas, null)!
    const { position, size } = sketch

    return { position, size, file: await toFile(sketch) }
}
