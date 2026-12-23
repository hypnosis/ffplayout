import { end, isOver, type Layer, layerTime, MIN_LAYER_SECONDS, mostUnder, overlap, type TimeLimits } from './layers.ts'
import { shiftDay } from './format.ts'
import type { LayersStep } from './layerSync.ts'
import { type Days, joinDays } from './midnight.ts'
import { gapsOf } from './schedule.ts'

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

/**
 * Все ролики и заставки подряд. Через полночь они тянутся одним куском, незагруженный день считается пустым. Ролик,
 * который зашёл в день `apart`, делится в полночь: его начало уже вышло, а продолжение меняют отдельно.
 */
export function slotsOf(days: Days, length: number, apart?: string): Slot[] {
    const dates = Object.keys(days).sort()
    const joined = joinDays(days, length, apart)
    const slots: Slot[] = []
    if (!dates.length) return slots
    const last = shiftDay(dates.at(-1)!, 1)

    for (let date = dates[0]!; date <= last; date = shiftDay(date, 1)) {
        const clips = days[date]?.clips ?? []
        const day = layerTime({ date, seconds: 0 })
        const own: Slot[] = [
            ...joined
                .filter((whole) => whole.date === date)
                .map(({ clip: { id, start, duration, in: from }, parts }) => ({
                    id,
                    start: day + start,
                    end:
                        layerTime({ date: parts.at(-1)!.date, seconds: start + duration }) -
                        (parts.length - 1) * length,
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

const limitsOf = ({ start, end: until }: Slot): TimeLimits => ({ from: start, to: until })

/** Над каким роликом стоит элемент. Стоит через границу — над тем, где его больше. */
export const slotOf = (layer: Layer, slots: readonly Slot[]) => mostUnder(layer, slots, limitsOf)

/** Элементы ролика. */
export const layersOver = (layers: readonly Layer[], slots: readonly Slot[], id: string) =>
    layers.filter((layer) => slotOf(layer, slots)?.id === id)

/** Правки элементов, которые поехали за роликами с такими номерами. */
export const changesOver = (changes: LayersStep['layers'], slots: readonly Slot[], ids: ReadonlySet<string>) =>
    changes.filter(({ after }) => after && ids.has(slotOf(after, slots)?.id ?? ''))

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

/** Сдвиг ролика бывает дробным. Элемент встаёт на целую секунду, но не раньше самого ролика. */
const roundUp = (seconds: number) => Math.ceil(seconds - EPSILON)
const isInteger = (seconds: number) => Math.abs(seconds - Math.round(seconds)) < EPSILON

/** Из-за округления элемент у конца ролика теряет секунду. Перед ним свободно — встаёт раньше и остаётся целым. */
function keepLength(layer: Layer, duration: number, { from }: TimeLimits, layers: readonly Layer[]): Layer {
    const whole = { ...layer, start: layer.start - 1, duration }

    return duration - layer.duration === 1 && whole.start >= from && !collides(whole, layers) ? whole : layer
}

export const collides = (layer: Layer, layers: readonly Layer[]) =>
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

/** Ролик, поверх которого положили другой. */
export interface Replaced {
    id: string
    /** Где начинается другой. */
    from: number
}

/** Что остаётся от элемента, когда его ролик с `from` заменили. Ролик остался — элемент обрежет граница ролика. */
function coverFrom(layer: Layer, from: number, stays: boolean): Layer | null {
    if (layer.start > from - EPSILON) return null
    return stays ? layer : crop(layer, { from: layer.start, to: Math.floor(from + EPSILON) }, MIN_LAYER_SECONDS)
}

/**
 * Новые места элементов после того, как ролики переставили из `before` в `after`. Элемент едет со своим роликом. Стоял
 * на всю длину — тянется вместе с ним, короткий остаётся, а что не влезло — обрезается. Ролик убрали — элементы на
 * месте. `played` — ролик, который поставили под LIVE: элементы над тем, что из-за него не вышло, пропадают, а до
 * `now` всё уже показано и не меняется. `replaced` — ролик, поверх которого с `from` положили другой: его элементы
 * после этого места пропадают. `laid` — ролик, который положили: следующий мог его обрезать, и элементы за новым концом
 * пропадают, а не достаются соседу. `null` — два элемента съехались на одном слое.
 */
export function followClips(
    layers: readonly Layer[],
    before: readonly Slot[],
    after: readonly Slot[],
    {
        played,
        laid = played,
        now = -Infinity,
        replaced,
    }: { played?: string; laid?: string; now?: number; replaced?: Replaced } = {},
): Layer[] | null {
    const target = after.find(({ id }) => id !== null && id === played)
    const isKept = (slot: Slot) => after.some((item) => isSameSlot(item, slot))
    const skipped =
        target &&
        skippedBy(
            target,
            before.filter((slot) => slot.id !== null),
            isKept,
            now,
        )
    const full = new Map<number, { duration: number; span: TimeLimits }>()
    const whole = new Map<number, Slot>()
    const changed = new Set<number>()
    const playing = new Map<number, Layer>()
    const placed = layers.flatMap((layer): Layer[] => {
        const slot = slotOf(layer, before)
        const kept = slot !== null && isKept(slot)
        const stays = slot !== null && slot.id !== null && (kept || slot.id === played)
        const covered = replaced && slot?.id === replaced.id
        const cut = covered
            ? coverFrom(layer, replaced.from, slotAfter(slot, after) !== undefined)
            : skipped && !stays
              ? cutOut(layer, skipped)
              : layer
        if (!cut) return []
        if (!slot || kept) return [cut]
        const next = slotAfter(slot, after)
        const shift = slot.id !== null && next ? next.anchor - slot.anchor : 0
        const moved = shift ? { ...cut, start: roundUp(cut.start + shift) } : cut
        if (next && slot.id !== null && slot.id === laid && moved.start > next.end - EPSILON) return []
        // Место, откуда ролик убрали или до которого он больше не достаёт, теперь под другим роликом или заставкой.
        const home = next && overlap(moved, limitsOf(next)) > 0 ? next : slotOf(moved, after)
        const fitted = home ? (cut === layer ? fitInto(moved, home) : moved) : moved

        if (cut === layer && next && home === next && isWhole(layer, slot)) whole.set(layer.id, next)
        else if (home && !isInteger(shift)) full.set(layer.id, { duration: moved.duration, span: spanOf(home) })
        changed.add(layer.id)
        if (slot.id !== null && slot.id === played) playing.set(layer.id, layer)
        return [fitted]
    })
    const result = placed.flatMap((layer) => {
        const slot = whole.get(layer.id)
        const own = full.get(layer.id)
        const origin = playing.get(layer.id)
        const kept = own ? keepLength(layer, own.duration, own.span, placed) : layer
        const moved = slot ? stretch(layer, slot, placed) : kept

        return origin ? (fromNow(moved, origin, now) ?? []) : [moved]
    })
    const clash = result.some((layer) => changed.has(layer.id) && collides(layer, result))

    return clash ? null : result
}

/**
 * Время, которое не выйдет из-за ролика под LIVE: он сам, остаток прерванного и всё до прежнего места ролика. Дальше
 * ролика, который остался на своём месте, пропуска нет.
 */
function skippedBy(
    { id, start, end: until }: Slot,
    clips: readonly Slot[],
    isKept: (clip: Slot) => boolean,
    now: number,
): TimeLimits {
    const from = Math.max(start, now)
    const own = clips.find((clip) => clip.id === id)
    const broken = clips.find((clip) => clip.id !== id && clip.start < from && clip.end > from)
    const next = clips.filter((clip) => clip.id !== id && clip.start >= from && isKept(clip)).map((clip) => clip.start)

    return { from, to: Math.min(Math.max(until, own?.start ?? 0, broken?.end ?? 0), ...next) }
}

/**
 * Элемент ролика под LIVE: часть, которая уехала в прошлое, обрезана. Уехал туда весь — на месте остаётся то, что он
 * успел показать, `null` — ничего не успел.
 */
function fromNow(moved: Layer, origin: Layer, now: number): Layer | null {
    const edge = Math.ceil(now - EPSILON)
    if (moved.start >= edge) return moved

    return crop(moved, { from: edge, to: Infinity }, 1) ?? crop(origin, { from: origin.start, to: edge }, 1)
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
 * начинается уже после него, не копируется. До `now` всё прошло, и копия начинается с этого места.
 */
export function copiesOver(
    layers: readonly Layer[],
    slot: Slot,
    newId: (layer: Layer) => number,
    now = -Infinity,
): Layer[] {
    const { from, to } = spanOf(slot)
    const span = { from: Math.max(from, roundUp(now)), to }
    const copies = layers.flatMap((layer) => {
        const moved = { ...layer, start: roundUp(slot.start + layer.start) }
        const cropped = crop(moved, span, Math.min(MIN_LAYER_SECONDS, layer.duration))

        return cropped ? [{ copy: { ...cropped, id: newId(layer) }, duration: layer.duration }] : []
    })
    const placed = copies.map(({ copy }) => copy)

    return copies.map(({ copy, duration }) => keepLength(copy, duration, span, placed))
}

/** Элемент, время которого ещё не вышло, с таким временем ролика в надписи. */
export function withTime(layers: readonly Layer[], time: string, now: number): Layer | undefined {
    const [hours, minutes] = time.split(':')
    const pattern = new RegExp(`(^|\\D)0?${Number(hours)}[:.]${minutes}(\\D|$)`)

    return layers.find(
        (layer) => !isOver(layer, now) && layer.look.kind === 'text' && pattern.test(layer.look.text ?? ''),
    )
}
