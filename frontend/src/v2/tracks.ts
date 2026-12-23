import {
    type Layer,
    type LayerPlace,
    layerPoint,
    layerTime,
    MIN_LAYER_SECONDS,
    PLACE_STEP,
    shiftLayers,
} from './layers.ts'
import type { Spans, TimeLimits, Track } from './layers.ts'
import { pointToX, type Ribbon, xToPoint } from './timeline.ts'
import type { Clip } from './types.ts'

/** Короче миллисекунды — погрешность дробных чисел, а не наложение. */
const EPSILON = 0.001
/** Уже этого элемента кнопки «Дублировать» и «Удалить» внутрь не помещаются. */
const TOOLS_ROOM = 104
/** От правого края элемента: там ручка, за которую его тянут. */
const TOOLS_INSIDE = 74
const TOOLS_BESIDE = 4
/** Две кнопки с промежутком. */
const TOOLS_WIDTH = 56
/** Зона у края, за которую тянут. */
const GRIP = 14
/** Столько от середины узкого элемента остаётся для переноса. */
const MIDDLE = 12

/** Место времени элемента на ленте, пиксели от её начала. */
export const timeToX = (time: number, ribbon: Ribbon) => pointToX(layerPoint(time), ribbon)
export const xToTime = (x: number, ribbon: Ribbon) => layerTime(xToPoint(x, ribbon))

/** Прошёл, идёт или ещё впереди. Идущий и прошедший не двигаются. */
export type Stage = 'past' | 'now' | 'future'

export function stageOf({ start, duration }: Pick<Layer, 'start' | 'duration'>, from: number): Stage {
    if (start + duration <= from) return 'past'
    return start < from ? 'now' : 'future'
}

/** Правка опоздала: элемент `now` уже вышел, а у того, что в эфире, она меняет начало или слой. */
export function isLate(now: Layer, { start, track }: Pick<Layer, 'start' | 'track'>, from: number) {
    const stage = stageOf(now, from)

    return stage === 'past' || (stage === 'now' && (start !== now.start || track !== now.track))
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

/** Зона захвата у края: сколько её внутри элемента и сколько снаружи. */
export interface Grip {
    inside: number
    outside: number
}

/** Элемент на ленте и свободное место до соседей по слою, пиксели. */
export interface ItemPlace {
    left: number
    width: number
    before: number
    after: number
}

/** Зона у края рядом с местом `room`. Треть зазора остаётся пустой: туда ставят новый элемент. */
function gripAt(width: number, room: number): Grip {
    const own = Math.min(GRIP, Math.max(0, (width - MIDDLE) / 2))
    const outside = Math.min(GRIP - own, Math.max(0, room) / 3)

    return { inside: Math.max(own, Math.min(GRIP - outside, width / 3)), outside }
}

/** За что тянут края. У узкого элемента зоны выходят наружу, у соседа вплотную место не отнимают. */
export const gripsOf = ({ width, before, after }: Pick<ItemPlace, 'width' | 'before' | 'after'>) => ({
    start: gripAt(width, before),
    end: gripAt(width, after),
})

/**
 * Где кнопки выбранного элемента: внутри, а у короткого — на ближайшем месте рядом, где они не закрывают края соседей
 * `others`. `view` — что видно на экране.
 */
export function toolsLeft(place: ItemPlace, others: readonly ItemPlace[], view: { left: number; right: number }) {
    const { left, width } = place
    const right = left + width
    if (width >= TOOLS_ROOM) return Math.max(left + TOOLS_BESIDE, Math.min(right, view.right) - TOOLS_INSIDE)

    const { start, end } = gripsOf(place)
    const own = { from: left - start.outside - TOOLS_BESIDE, to: right + end.outside + TOOLS_BESIDE }
    const edges = others.flatMap((item) => {
        const grips = gripsOf(item)
        const until = item.left + item.width

        return [
            { from: item.left - grips.start.outside, to: item.left + grips.start.inside },
            { from: until - grips.end.inside, to: until + grips.end.outside },
        ]
    })
    const taken = [own, ...edges].filter(({ from, to }) => to > view.left && from < view.right)
    const isFree = (x: number) =>
        x >= view.left &&
        x + TOOLS_WIDTH <= view.right &&
        taken.every(({ from, to }) => x >= to || x + TOOLS_WIDTH <= from)
    const distance = (x: number) => Math.abs(x + TOOLS_WIDTH / 2 - (left + right) / 2)
    const [nearest] = [...taken.map(({ to }) => to), ...taken.map(({ from }) => from - TOOLS_WIDTH)]
        .filter(isFree)
        .sort((a, b) => distance(a) - distance(b))

    // На экране всё занято краями: остаёмся рядом со своим элементом.
    return nearest ?? (own.to + TOOLS_WIDTH <= view.right ? own.to : own.from - TOOLS_WIDTH)
}

/** Пока выбирали, LIVE мог уйти дальше начала места: тогда оно начинается сразу за LIVE. Прошло целиком — длина прежняя. */
export function placeAfterLive(place: LayerPlace, { from }: TimeLimits): LayerPlace {
    if (place.start >= from) return place
    const start = Math.ceil(from / PLACE_STEP) * PLACE_STEP

    if (place.end === undefined || place.end - start >= MIN_LAYER_SECONDS) return { ...place, start }
    return { ...place, start, end: start + place.end - place.start }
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
    spans: Spans = [],
): Layer[] | null {
    if (group.some((layer) => stageOf(layer, limits.from) !== 'future')) return null
    return shiftLayers(group, { shift: Math.round(shift), rows: 0 }, layers, tracks, limits, spans)
}
