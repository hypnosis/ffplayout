import {
    type Layer,
    type LayerPlace,
    layerPoint,
    layerTime,
    MIN_LAYER_SECONDS,
    PLACE_STEP,
    shiftLayers,
} from './layers.ts'
import type { TimeLimits, Track } from './layers.ts'
import { pointToX, type Ribbon, xToPoint } from './timeline.ts'
import type { Clip } from './types.ts'

/** Короче миллисекунды — погрешность дробных чисел, а не наложение. */
const EPSILON = 0.001
/** Уже этого элемента урна внутрь не помещается. */
const BIN_ROOM = 74
/** От правого края элемента: там ручка, за которую его тянут. */
const BIN_INSIDE = 44
const BIN_BESIDE = 4
const BIN_WIDTH = 30

/** Место времени элемента на ленте, пиксели от её начала. */
export const timeToX = (time: number, ribbon: Ribbon) => pointToX(layerPoint(time), ribbon)
export const xToTime = (x: number, ribbon: Ribbon) => layerTime(xToPoint(x, ribbon))

/** Прошёл, идёт или ещё впереди. Идущий и прошедший не двигаются. */
export type Stage = 'past' | 'now' | 'future'

export function stageOf({ start, duration }: Pick<Layer, 'start' | 'duration'>, from: number): Stage {
    if (start + duration <= from) return 'past'
    return start < from ? 'now' : 'future'
}

/** Номер полосы под указателем, а если он мимо всех — ближайшей. `-1` — полос нет. */
export function nearestRow(y: number, rows: readonly { top: number; bottom: number }[]) {
    let best = -1
    let distance = Infinity

    rows.forEach(({ top, bottom }, index) => {
        const gap = Math.max(top - y, y - bottom, 0)

        if (gap < distance) {
            distance = gap
            best = index
        }
    })
    return best
}

/** Где урна выбранного элемента: внутри, а у короткого рядом. `viewRight` — правый край экрана на ленте. */
export function binLeft({ left, width }: { left: number; width: number }, viewRight: number) {
    const right = left + width

    if (width >= BIN_ROOM) return Math.max(left + BIN_BESIDE, Math.min(right, viewRight) - BIN_INSIDE)
    return right + BIN_WIDTH < viewRight ? right + BIN_BESIDE : left - BIN_WIDTH
}

/** Пока выбирали в меню, LIVE мог уйти дальше начала места: тогда оно начинается сразу за LIVE. */
export function placeAfterLive(place: LayerPlace, { from }: TimeLimits): LayerPlace {
    if (place.start >= from) return place
    const start = Math.ceil(from / PLACE_STEP) * PLACE_STEP

    return place.end !== undefined && place.end - start < MIN_LAYER_SECONDS ? place : { ...place, start }
}

/** Ролики одного дня, сдвинутые вместе. `null` — кто-то упёрся в другой ролик, в прошлое или в конец дня. */
export function shiftClips(
    group: readonly Clip[],
    shift: number,
    clips: readonly Clip[],
    { from, length }: { from: number; length: number },
): Clip[] | null {
    const moving = new Set(group.map(({ id }) => id))
    const rest = clips.filter(({ id }) => !moving.has(id))
    const moved = group.map((clip) => ({ ...clip, start: clip.start + shift }))
    const stuck = moved.some(({ start, duration }) => {
        const end = start + duration

        return (
            start < from - EPSILON ||
            end > length + EPSILON ||
            rest.some((item) => item.start < end - EPSILON && item.start + item.duration > start + EPSILON)
        )
    })

    return stuck ? null : moved
}

/** Элементы, сдвинутые вместе с роликами. Места рядом не ищет: `null` — кто-то упёрся или уже вышел в эфир. */
export function shiftAlong(
    group: readonly Layer[],
    shift: number,
    layers: readonly Layer[],
    tracks: readonly Track[],
    limits: TimeLimits,
): Layer[] | null {
    if (group.some((layer) => stageOf(layer, limits.from) !== 'future')) return null
    return shiftLayers(group, { shift: Math.round(shift), rows: 0 }, layers, tracks, limits)
}
