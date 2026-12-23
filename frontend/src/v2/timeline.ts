import { daysBetween, shiftDay } from './format.ts'
import type { Clip, Segment } from './types.ts'

/** Масштаб в пикселях на час. На самом крупном 30-секундный ролик шириной с палец. */
export const MIN_SCALE = 40
export const MAX_SCALE = 7200
export const DEFAULT_SCALE = 88
/** Уже этого клип не рисуем: несколько таких подряд показываем одной полосой. */
export const MIN_CLIP_WIDTH = 8
/** Ближе стольких пикселей ролик или элемент прилипает к соседнему краю. */
export const SNAP_PIXELS = 8

const HOUR = 3600
const MIN_TICK_WIDTH = 58
const TICK_STEPS = [60, 300, 600, 1800, HOUR, 2 * HOUR]

/** Лента: дни подряд, начиная с `first`, каждый длиной `dayLength` секунд. */
export interface Ribbon {
    first: string
    count: number
    dayLength: number
    /** Пикселей в секунде. */
    pixels: number
}

/** Место на ленте: эфирный день и секунды от его начала. */
export interface RibbonPoint {
    date: string
    seconds: number
}

export function pointToX({ date, seconds }: RibbonPoint, { first, dayLength, pixels }: Ribbon) {
    return (daysBetween(first, date) * dayLength + seconds) * pixels
}

/** За краями ленты — её первая и последняя точки. */
export function xToPoint(x: number, { first, count, dayLength, pixels }: Ribbon): RibbonPoint {
    const time = Math.max(0, x / pixels)
    const index = Math.min(Math.floor(time / dayLength), Math.max(0, count - 1))

    return { date: shiftDay(first, index), seconds: Math.min(time - index * dayLength, dayLength) }
}

/** Сдвигает место на `delta` секунд, через границу дня тоже. */
export function shiftPoint({ date, seconds }: RibbonPoint, delta: number, dayLength: number): RibbonPoint {
    const time = seconds + delta
    const days = Math.floor(time / dayLength)

    return { date: shiftDay(date, days), seconds: time - days * dayLength }
}

/** Маркер встаёт на самый мелкий из этих шагов, который различим на экране. */
const MARKER_STEPS = [1, 10, 60, 300]
const MARKER_SNAP = 5

/** Место маркера под указателем: край ролика, если он рядом, иначе ровное время. */
export function markerTime(wanted: number, clips: readonly Clip[], pixels: number, dayLength: number) {
    const step = MARKER_STEPS.find((seconds) => seconds * pixels >= 1) ?? MARKER_STEPS.at(-1)!
    const [edge] = clips
        .flatMap(({ start, duration }) => [start, start + duration])
        .filter((time) => Math.abs(time - wanted) * pixels <= MARKER_SNAP && time < dayLength)
        .sort((a, b) => Math.abs(a - wanted) - Math.abs(b - wanted))

    return edge ?? Math.min(dayLength - step, Math.max(0, Math.round(wanted / step) * step))
}

/** Дни, которые попадают в полосу от `from` до `to` пикселей, и ещё `extra` дней с каждой стороны. */
export function daysInView(from: number, to: number, ribbon: Ribbon, extra = 0): string[] {
    const { first, count, dayLength, pixels } = ribbon
    const width = dayLength * pixels
    const start = Math.max(0, Math.floor(from / width) - extra)
    const end = Math.min(count, Math.ceil(to / width) + extra)

    return Array.from({ length: Math.max(0, end - start) }, (_, index) => shiftDay(first, start + index))
}

export type BlockState = 'past' | 'now' | 'future'

/** Прямоугольник на таймлайне: один отрезок или пачка роликов, которые слишком узки по отдельности. */
export interface Block {
    key: string
    segment: Segment | Clip
    start: number
    duration: number
    state: BlockState
    /** Сколько роликов в пачке, у обычного отрезка 1. */
    count: number
}

export interface BlockOptions {
    /** Номер отрезка, где сейчас эфир. Всё до него прошло. */
    nowIndex: number
    /** Эти клипы рисуем отдельно при любой ширине. */
    selected?: readonly string[]
}

export function clipId(segment: Segment | Clip) {
    return 'id' in segment ? segment.id : ''
}

export function toBlocks(list: readonly (Segment | Clip)[], scale: number, options: BlockOptions): Block[] {
    const { nowIndex, selected = [] } = options
    const narrow = (MIN_CLIP_WIDTH / scale) * HOUR
    const blocks: Block[] = []
    let run: Block[] = []

    const flush = () => {
        const count = run.filter((block) => block.segment.kind !== 'filler').length

        if (count > 1) {
            const first = run[0]!
            const last = run.at(-1)!

            blocks.push({
                ...first,
                key: `pack-${first.key}`,
                duration: last.start + last.duration - first.start,
                count,
            })
        } else blocks.push(...run)
        run = []
    }

    list.forEach((segment, index) => {
        const { start, duration } = segment
        const id = clipId(segment)
        const state = index < nowIndex ? 'past' : index === nowIndex ? 'now' : 'future'
        const block: Block = { key: id || `filler-${start}`, segment, start, duration, state, count: 1 }

        if (duration < narrow && !selected.includes(id)) {
            if (run.length && run[0]!.state !== state) flush()
            run.push(block)
        } else {
            flush()
            blocks.push(block)
        }
    })
    flush()
    return blocks
}

export interface TimeRange {
    from: number
    to: number
}

export function inRange<T extends { start: number; duration: number }>(items: readonly T[], { from, to }: TimeRange) {
    return items.filter((item) => item.start < to && item.start + item.duration > from)
}

/** Отметки шкалы в секундах от начала дня. Стоят на ровном времени суток, даже если день начинается не с полуночи. */
export function ticks(scale: number, range: TimeRange, dayStart: number) {
    const step = TICK_STEPS.find((seconds) => (seconds / HOUR) * scale >= MIN_TICK_WIDTH) ?? TICK_STEPS.at(-1)!
    const result: number[] = []

    for (let time = Math.ceil((dayStart + range.from) / step) * step; time < dayStart + range.to; time += step) {
        result.push(time - dayStart)
    }
    return result
}

/** Ползунок от 0 до 100 меняет масштаб в одно и то же число раз на каждом шаге. */
export function sliderToScale(value: number) {
    return MIN_SCALE * (MAX_SCALE / MIN_SCALE) ** (value / 100)
}

export function scaleToSlider(scale: number) {
    return (Math.log(scale / MIN_SCALE) / Math.log(MAX_SCALE / MIN_SCALE)) * 100
}

/** Как глубоко указатель зашёл в край отрезка шириной `edge`: от -1 у начала до 1 у конца, внутри 0. */
export function edgeDepth(position: number, from: number, to: number, edge: number) {
    const before = from + edge - position
    const after = position - (to - edge)
    const depth = Math.min(1, Math.max(before, after) / edge)

    return depth > 0 ? Math.sign(after - before) * depth : 0
}

/** Тачпад шлёт сведение мелкими шагами, мышь — крупными: дальше стольких пикселей шаг не растёт. */
const WHEEL_MAX = 30
const WHEEL_ZOOM = 0.01
/** Сколько пикселей в строке и в странице, если колесо считает ими. */
const WHEEL_UNITS = [1, 16, 400]

/** Во сколько раз колесо с Ctrl меняет масштаб. От себя — крупнее. */
export function wheelZoom({ deltaY, deltaMode }: Pick<WheelEvent, 'deltaY' | 'deltaMode'>) {
    const pixels = deltaY * (WHEEL_UNITS[deltaMode] ?? 1)

    return Math.exp(-Math.min(WHEEL_MAX, Math.max(-WHEEL_MAX, pixels)) * WHEEL_ZOOM)
}

export function clampScale(scale: number) {
    return Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale))
}
