import { FRAME_UNITS, type LayerBox, type Size } from '../../layerPicture.ts'
import type { LayerLine, LayerLook } from '../../layers.ts'
import { snapsOf } from '../../snap.ts'

const MIN_WIDTH = 6
const MAX_WIDTH = 100
const MIN_HEIGHT = 1
const MAX_HEIGHT = 100
/** Текст растёт медленнее указателя: вместе с буквами растёт и вся строка. */
const TEXT_RATE = 0.9
/** Ближе этого к ровной линии конец встаёт ровно, единицы кадра. */
const FLAT_WITHIN = 1.5
/** Насколько точка отстоит от конца линии, чтобы не закрыть наконечник, единицы кадра. */
const HANDLE_GAP = 7

/** Место или сдвиг в процентах кадра. */
export interface FramePoint {
    x: number
    y: number
}
export type LineEnd = 'start' | 'end'
export const LINE_ENDS: { name: LineEnd; title: string }[] = [
    { name: 'start', title: 'Начало' },
    { name: 'end', title: 'Конец' },
]

const clamp = (value: number, from: number, to: number) => Math.min(to, Math.max(from, value))
/** Сколько единиц кадра в одном проценте его ширины и высоты. */
const unitsOf = ([width, height]: Size) => ({ x: FRAME_UNITS / 100, y: (FRAME_UNITS * height) / width / 100 })

export const isLine = (look: LayerLook): look is LayerLook & { line: LayerLine } =>
    look.kind === 'shape' && look.shape === 'line' && look.line !== null

export function endsOf({ x1, y1, x2, y2 }: LayerLine): Record<LineEnd, FramePoint> {
    return { start: { x: x1, y: y1 }, end: { x: x2, y: y2 } }
}

export function moveLook(look: LayerLook, by: FramePoint): LayerLook {
    if (!isLine(look)) return { ...look, x: clamp(look.x + by.x, -5, 95), y: clamp(look.y + by.y, -3, 95) }
    const { x1, y1, x2, y2 } = look.line
    const x = clamp(by.x, -Math.min(x1, x2), 100 - Math.max(x1, x2))
    const y = clamp(by.y, -Math.min(y1, y2), 100 - Math.max(y1, y2))

    return { ...look, line: { ...look.line, x1: x1 + x, y1: y1 + y, x2: x2 + x, y2: y2 + y } }
}

/** Ширина и высота прямоугольника меняются отдельно, остальные элементы сохраняют форму. */
const isFree = ({ kind, shape }: LayerLook) => kind === 'shape' && shape !== 'circle'

/** Элемент другой ширины той же формы. */
const withWidth = (look: LayerLook, w: number, canvas: Size): LayerLook =>
    look.kind === 'shape' && look.shape === 'circle' ? { ...look, w, h: (w * canvas[0]) / canvas[1] } : { ...look, w }

/** Высокая картинка, подогнанная под кадр, бывает уже обычного предела: сразу до него она не вырастает. */
const minWidth = ({ w }: LayerLook) => Math.min(MIN_WIDTH, w)

/** Тянет правый нижний угол. Картинка, текст и круг сохраняют форму. */
export function resizeLook(look: LayerLook, by: FramePoint, canvas: Size): LayerLook {
    const w = clamp(look.w + by.x * (look.kind === 'text' ? TEXT_RATE : 1), minWidth(look), MAX_WIDTH)

    return isFree(look) ? { ...look, w, h: clamp(look.h + by.y, MIN_HEIGHT, MAX_HEIGHT) } : withWidth(look, w, canvas)
}

/** Ставит конец линии в `to`. `straight` — только под углом, кратным 45°. */
export function moveEnd(line: LayerLine, end: LineEnd, to: FramePoint, straight: boolean, canvas: Size): LayerLine {
    const units = unitsOf(canvas)
    const other = endsOf(line)[end === 'start' ? 'end' : 'start']
    let dx = (to.x - other.x) * units.x
    let dy = (to.y - other.y) * units.y

    if (straight) {
        const step = Math.PI / 4
        const angle = Math.round(Math.atan2(dy, dx) / step) * step
        // Знак вместо синуса с косинусом: иначе ровная линия уходила бы на доли пикселя.
        const u = Math.sign(Math.round(Math.cos(angle) * 2))
        const v = Math.sign(Math.round(Math.sin(angle) * 2))
        const room = (side: number, place: number, unit: number) =>
            side ? (side > 0 ? 100 - place : place) * unit : Infinity
        const wanted = Math.hypot(dx, dy) / Math.hypot(u, v)
        const length = Math.min(wanted, room(u, other.x, units.x), room(v, other.y, units.y))

        dx = u * length
        dy = v * length
    } else {
        if (Math.abs(dy) < FLAT_WITHIN) dy = 0
        if (Math.abs(dx) < FLAT_WITHIN) dx = 0
    }
    // Концы сошлись: такой линии не видно.
    if (!dx && !dy) return line
    const x = clamp(other.x + dx / units.x, 0, 100)
    const y = clamp(other.y + dy / units.y, 0, 100)

    return end === 'start' ? { ...line, x1: x, y1: y } : { ...line, x2: x, y2: y }
}

/** Где стоит точка, за которую тянут конец линии: чуть дальше самого конца. */
export function endHandle(line: LayerLine, end: LineEnd, canvas: Size): FramePoint {
    const units = unitsOf(canvas)
    const ends = endsOf(line)
    const own = ends[end]
    const other = ends[end === 'start' ? 'end' : 'start']
    const dx = (own.x - other.x) * units.x
    const dy = (own.y - other.y) * units.y
    const length = Math.hypot(dx, dy) || 1

    return {
        x: clamp(own.x + ((dx / length) * HANDLE_GAP) / units.x, 3, 97),
        y: clamp(own.y + ((dy / length) * HANDLE_GAP) / units.y, 5, 95),
    }
}

// Прилипание

/** Меньше этого — погрешность дробных чисел, проценты кадра. */
const EPSILON = 1e-6
const CENTER = 50

/** Прямоугольник на кадре в процентах. */
export interface FrameBox {
    left: number
    top: number
    width: number
    height: number
}

/** Места по каждой оси, к которым прилипают края и центр. */
export interface FrameTargets {
    x: number[]
    y: number[]
}

/** Где показать направляющие. `null` — по этой оси ничего не прилипло. */
export interface Guides {
    x: number | null
    y: number | null
}

export const NO_GUIDES: Guides = { x: null, y: null }

export interface Snapped {
    look: LayerLook
    guides: Guides
}

export const toFrameBox = ({ position, size }: LayerBox, [width, height]: Size): FrameBox => ({
    left: (position[0] / width) * 100,
    top: (position[1] / height) * 100,
    width: (size[0] / width) * 100,
    height: (size[1] / height) * 100,
})

const edgesX = ({ left, width }: FrameBox) => [left, left + width / 2, left + width]
const edgesY = ({ top, height }: FrameBox) => [top, top + height / 2, top + height]

/** Края и центры остальных элементов и центр кадра. */
export const frameTargets = (others: readonly FrameBox[]): FrameTargets => ({
    x: [CENTER, ...others.flatMap(edgesX)],
    y: [CENTER, ...others.flatMap(edgesY)],
})

/** Направляющая видна, только если край и правда встал на цель. */
const guideAt = (target: number | undefined, place: number) =>
    target !== undefined && Math.abs(target - place) < EPSILON ? target : null

/** Двигает элемент, который занимал `box`. `near` — допуск по осям в процентах кадра. */
export function snapMove(
    look: LayerLook,
    by: FramePoint,
    box: FrameBox,
    targets: FrameTargets,
    near: FramePoint,
): Snapped {
    const shifted = { ...box, left: box.left + by.x, top: box.top + by.y }
    const [x] = snapsOf(edgesX(shifted), targets.x, near.x)
    const [y] = snapsOf(edgesY(shifted), targets.y, near.y)
    const to = { x: by.x + (x?.shift ?? 0), y: by.y + (y?.shift ?? 0) }
    const next = moveLook(look, to)
    const cornerOf = (item: LayerLook) => (isLine(item) ? endsOf(item.line).start : item)
    // Элемент мог упереться в край кадра и до цели не дойти.
    const passed = (axis: 'x' | 'y') => cornerOf(next)[axis] - cornerOf(look)[axis]

    return {
        look: next,
        guides: {
            x: guideAt(x?.target, (x?.target ?? 0) - to.x + passed('x')),
            y: guideAt(y?.target, (y?.target ?? 0) - to.y + passed('y')),
        },
    }
}

/**
 * Тянет правый нижний угол: прилипают правый и нижний край. `box` — где элемент сейчас, при ширине `width`. Если
 * элемент сохраняет форму, размер задаёт та ось, где цель ближе.
 */
export function snapResize(
    look: LayerLook,
    by: FramePoint,
    { box, width }: { box: FrameBox; width: number },
    canvas: Size,
    targets: FrameTargets,
    near: FramePoint,
): Snapped {
    const free = resizeLook(look, by, canvas)
    const isRect = isFree(look)
    /** Во сколько раз сторона больше `w`. */
    const share = { x: box.width / width, y: box.height / width }
    const sidesOf = ({ w, h }: LayerLook) => (isRect ? { x: w, y: h } : { x: share.x * w, y: share.y * w })
    const sides = sidesOf(free)
    const fits = (size: number, min: number, max: number) => size >= min && size <= max
    const x = snapsOf([box.left + sides.x], targets.x, near.x).find(({ target }) =>
        fits((target - box.left) / (isRect ? 1 : share.x), minWidth(look), MAX_WIDTH),
    )
    const y = snapsOf([box.top + sides.y], targets.y, near.y).find(({ target }) =>
        isRect
            ? fits(target - box.top, MIN_HEIGHT, MAX_HEIGHT)
            : fits((target - box.top) / share.y, minWidth(look), MAX_WIDTH),
    )
    let next = free

    if (isRect) next = { ...free, w: x ? x.target - box.left : free.w, h: y ? y.target - box.top : free.h }
    else if (x && (!y || Math.abs(x.shift) / near.x <= Math.abs(y.shift) / near.y))
        next = withWidth(free, (x.target - box.left) / share.x, canvas)
    else if (y) next = withWidth(free, (y.target - box.top) / share.y, canvas)

    const placed = sidesOf(next)

    return {
        look: next,
        guides: { x: guideAt(x?.target, box.left + placed.x), y: guideAt(y?.target, box.top + placed.y) },
    }
}

/** Ставит конец линии. С `straight` важнее ровный угол: тогда конец не прилипает. */
export function snapEnd(
    look: LayerLook & { line: LayerLine },
    end: LineEnd,
    to: FramePoint,
    straight: boolean,
    canvas: Size,
    targets: FrameTargets,
    near: FramePoint,
): Snapped {
    const [x] = straight ? [] : snapsOf([to.x], targets.x, near.x)
    const [y] = straight ? [] : snapsOf([to.y], targets.y, near.y)
    const line = moveEnd(look.line, end, { x: x?.target ?? to.x, y: y?.target ?? to.y }, straight, canvas)
    const placed = endsOf(line)[end]

    return { look: { ...look, line }, guides: { x: guideAt(x?.target, placed.x), y: guideAt(y?.target, placed.y) } }
}
