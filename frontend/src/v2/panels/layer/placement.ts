import { FRAME_UNITS, type Size } from '../../layerPicture.ts'
import type { LayerLine, LayerLook } from '../../layers.ts'

const MIN_WIDTH = 6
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

/** Тянет правый нижний угол. Картинка, текст и круг сохраняют форму. */
export function resizeLook(look: LayerLook, by: FramePoint, canvas: Size): LayerLook {
    const w = clamp(look.w + by.x * (look.kind === 'text' ? TEXT_RATE : 1), MIN_WIDTH, 100)

    if (look.kind !== 'shape') return { ...look, w }
    return { ...look, w, h: look.shape === 'circle' ? (w * canvas[0]) / canvas[1] : clamp(look.h + by.y, 1, 100) }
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
