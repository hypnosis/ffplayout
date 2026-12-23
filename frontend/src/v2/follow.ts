import { end, isOver, type Layer, layerTime, MIN_LAYER_SECONDS, type TimeLimits } from './layers.ts'
import { shiftDay } from './format.ts'
import { gapsOf } from './schedule.ts'
import type { Clip } from './types.ts'

/** Короче миллисекунды — погрешность дробных чисел. */
const EPSILON = 0.001
/** Ролик бывает с долями секунды, а элемент нет: настолько элемент на всю длину может быть короче. */
const WHOLE_TOLERANCE = 1

/** Ролик или заставка до следующего ролика на оси времени элементов. */
export interface Slot {
    /** Номер ролика, у заставки его нет. */
    id: string | null
    start: number
    end: number
    /** Где было бы начало файла. Обрезали начало ролика — оно на месте, сдвинули ролик — сдвинулось. */
    anchor: number
}

type Days = Readonly<Record<string, { clips: readonly Clip[] }>>

/** Все ролики и заставки подряд. Заставка тянется через полночь, незагруженный день считается пустым. */
export function slotsOf(days: Days, length: number): Slot[] {
    const dates = Object.keys(days).sort()
    const slots: Slot[] = []
    if (!dates.length) return slots
    const last = shiftDay(dates.at(-1)!, 1)

    for (let date = dates[0]!; date <= last; date = shiftDay(date, 1)) {
        const clips = days[date]?.clips ?? []
        const day = layerTime({ date, seconds: 0 })
        const own: Slot[] = [
            ...clips.map(({ id, start, duration, in: from }) => ({
                id,
                start: day + start,
                end: day + start + duration,
                anchor: day + start - from,
            })),
            ...gapsOf(clips, length).map((gap) => ({
                id: null,
                start: day + gap.start,
                end: day + gap.end,
                anchor: 0,
            })),
        ].sort((a, b) => a.start - b.start)
        const before = slots.at(-1)
        const [first] = own

        if (before && first && !before.id && !first.id && first.start - before.end < EPSILON) {
            before.end = first.end
            own.shift()
        }
        slots.push(...own)
    }
    return slots
}

/** Границы для элементов: целые секунды внутри ролика. */
const spanOf = ({ start, end: until }: Slot): TimeLimits => ({
    from: Math.ceil(start - EPSILON),
    to: Math.floor(until + EPSILON),
})
export const spansOf = (slots: readonly Slot[]) => slots.map(spanOf).filter(({ from, to }) => to > from)

const overlap = (layer: Layer, { start, end: until }: Slot) =>
    Math.min(end(layer), until) - Math.max(layer.start, start)

/** Над каким роликом стоит элемент. Стоит через границу — над тем, где его больше. */
export function slotOf(layer: Layer, slots: readonly Slot[]): Slot | null {
    let best: Slot | null = null

    for (const slot of slots) {
        const size = overlap(layer, slot)

        if (size > 0 && (!best || size > overlap(layer, best))) best = slot
    }
    return best
}

/** Элементы ролика. */
export const layersOver = (layers: readonly Layer[], slots: readonly Slot[], id: string) =>
    layers.filter((layer) => slotOf(layer, slots)?.id === id)

function crop(layer: Layer, { from, to }: TimeLimits, shortest: number): Layer | null {
    const start = Math.max(layer.start, from)
    const duration = Math.min(end(layer), to) - start

    if (duration < shortest) return null
    return start === layer.start && duration === layer.duration ? layer : { ...layer, start, duration }
}

/** Обрезает элемент по границам ролика. От него осталось слишком мало — встаёт у края, где его больше. */
export function fitInto(layer: Layer, slot: Slot): Layer {
    const span = spanOf(slot)
    const cropped = crop(layer, span, MIN_LAYER_SECONDS)
    if (cropped || span.to - span.from < MIN_LAYER_SECONDS) return cropped ?? layer
    const start = Math.min(Math.max(layer.start, span.from), span.to - MIN_LAYER_SECONDS)

    return { ...layer, start, duration: MIN_LAYER_SECONDS }
}

const isSameSlot = (one: Slot, other: Slot) =>
    one.id === other.id &&
    Math.abs(one.start - other.start) < EPSILON &&
    Math.abs(one.end - other.end) < EPSILON &&
    Math.abs(one.anchor - other.anchor) < EPSILON

function isWhole(layer: Layer, slot: Slot) {
    const { from, to } = spanOf(slot)

    return Math.abs(layer.start - from) <= WHOLE_TOLERANCE && Math.abs(end(layer) - to) <= WHOLE_TOLERANCE
}

/** Растягивает элемент до границ ролика, но не дальше соседей. */
function stretch(layer: Layer, slot: Slot, layers: readonly Layer[]): Layer {
    const row = layers.filter(({ id, track }) => id !== layer.id && track === layer.track)
    const span = spanOf(slot)
    const start = Math.max(span.from, ...row.filter((item) => end(item) <= layer.start).map(end))
    const until = Math.min(span.to, ...row.filter((item) => item.start >= end(layer)).map((item) => item.start))

    return { ...layer, start, duration: until - start }
}

const collides = (layer: Layer, layers: readonly Layer[]) =>
    layers.some(
        (item) =>
            item.id !== layer.id && item.track === layer.track && item.start < end(layer) && end(item) > layer.start,
    )

/** Что стало с роликом или заставкой. Заставка держится за край: сперва за начало, потом за конец. */
function slotAfter(slot: Slot, slots: readonly Slot[]) {
    const gaps = slots.filter(({ id }) => id === null)

    if (slot.id !== null) return slots.find(({ id }) => id === slot.id)
    return (
        gaps.find(({ start }) => Math.abs(start - slot.start) < EPSILON) ??
        gaps.find((gap) => Math.abs(gap.end - slot.end) < EPSILON)
    )
}

/**
 * Новые места элементов после того, как ролики переставили из `before` в `after`. Элемент едет со своим роликом. Стоял
 * на всю длину — тянется вместе с ним, короткий остаётся, а что не влезло — обрезается. Ролик убрали — элементы на
 * месте. `played` — ролик, который поставили под LIVE: элементы над тем, что из-за него не вышло, пропадают. `null` —
 * два элемента съехались на одном слое.
 */
export function followClips(
    layers: readonly Layer[],
    before: readonly Slot[],
    after: readonly Slot[],
    played?: string,
): Layer[] | null {
    const target = after.find(({ id }) => id !== null && id === played)
    const skipped = target && skippedBy(target, before)
    const whole = new Map<number, Slot>()
    const changed = new Set<number>()
    const placed = layers.flatMap((layer): Layer[] => {
        const slot = slotOf(layer, before)
        const cut = skipped && slot?.id !== played ? cutOut(layer, skipped) : layer
        if (!cut) return []
        if (!slot || after.some((item) => isSameSlot(item, slot))) return [cut]
        const next = slotAfter(slot, after)
        const shift = slot.id !== null && next ? next.anchor - slot.anchor : 0
        const moved = shift ? { ...cut, start: Math.round(cut.start + shift) } : cut
        // Место, откуда ролик убрали или до которого он больше не достаёт, теперь под другим роликом или заставкой.
        const home = next && overlap(moved, next) > 0 ? next : slotOf(moved, after)
        const fitted = home ? (cut === layer ? fitInto(moved, home) : moved) : moved

        if (cut === layer && next && home === next && isWhole(layer, slot)) whole.set(layer.id, next)
        changed.add(layer.id)
        return [fitted]
    })
    const result = placed.map((layer) => {
        const slot = whole.get(layer.id)

        return slot ? stretch(layer, slot, placed) : layer
    })
    const clash = result.some((layer) => changed.has(layer.id) && collides(layer, result))

    return clash ? null : result
}

/** Время, которое не выйдет из-за ролика под LIVE: он сам, остаток прерванного и всё до прежнего места ролика. */
function skippedBy({ id, start, end: until }: Slot, before: readonly Slot[]): TimeLimits {
    const own = before.find((slot) => slot.id === id)
    const broken = before.find((slot) => slot.id !== null && slot.id !== id && slot.start < start && slot.end > start)

    return { from: start, to: Math.max(until, own?.start ?? 0, broken?.end ?? 0) }
}

/** Что останется от элемента без этого времени. Уже начатый элемент обрывается на LIVE, даже если успел мало. */
function cutOut(layer: Layer, { from, to }: TimeLimits): Layer | null {
    if (end(layer) <= from || layer.start >= to) return layer
    const edge = Math.ceil(from - EPSILON)

    if (layer.start < edge) return crop(layer, { from: layer.start, to: edge }, 1)
    return crop(layer, { from: Math.ceil(to - EPSILON), to: Infinity }, MIN_LAYER_SECONDS)
}

/**
 * Копии элементов для повтора ролика. У `layers` время от начала ролика. Что не помещается в повтор, обрезается, а что
 * начинается уже после него, не копируется.
 */
export function copiesOver(layers: readonly Layer[], slot: Slot, newId: () => number): Layer[] {
    return layers.flatMap((layer) => {
        const moved = { ...layer, start: Math.round(slot.start + layer.start) }
        const cropped = crop(moved, spanOf(slot), Math.min(MIN_LAYER_SECONDS, layer.duration))

        return cropped ? [{ ...cropped, id: newId() }] : []
    })
}

/** Элемент, время которого ещё не вышло, с таким временем ролика в надписи. */
export function withTime(layers: readonly Layer[], time: string, now: number): Layer | undefined {
    const [hours, minutes] = time.split(':')
    const pattern = new RegExp(`(^|\\D)0?${Number(hours)}[:.]${minutes}(\\D|$)`)

    return layers.find(
        (layer) => !isOver(layer, now) && layer.look.kind === 'text' && pattern.test(layer.look.text ?? ''),
    )
}
