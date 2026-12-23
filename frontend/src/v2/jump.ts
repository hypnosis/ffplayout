import { renamePicture } from './layerSync.ts'
import type { Layer } from './layers.ts'
import { byStart, isInside, MIN_CLIP_SECONDS, nextId, resizeLive } from './schedule.ts'
import type { Clip } from './types.ts'

const EPSILON = 0.001
/** Настолько могут не сойтись ролики, которые стоят вплотную: сервер складывает длины дробными числами. */
const SEAM = 0.01
/** Более короткий остаток сервер пропускает. */
const MIN_REST_SECONDS = 1
/** Столько оборванных роликов помнит браузер. */
const KEEP_CUTS = 100

const end = ({ start, duration }: Pick<Clip, 'start' | 'duration'>) => start + duration
const roundMs = (seconds: number) => Math.round(seconds * 1000) / 1000

// Какой ролик поставить

/** Начало ролика, который ставят под LIVE: сервер хранит время до миллисекунд. */
export const jumpStart = roundMs

/** Первый ролик после LIVE. Завтрашний, то есть после `length`, — только вплотную за тем, что идёт. */
export function nextClip(clips: readonly Clip[], position: number, length = Infinity): Clip | null {
    const next = byStart(clips).find(({ start }) => start > position) ?? null
    if (!next || next.start < length - EPSILON) return next
    const current = clips.find((clip) => clip.start <= position && end(clip) > position)

    return current && next.start - end(current) <= SEAM ? next : null
}

/** Последний ролик перед тем, что идёт. Заставки и прямые эфиры пропускает: повторять в них нечего. */
export function previousClip(clips: readonly Clip[], position: number): Clip | null {
    const current = clips.find((clip) => clip.start <= position && end(clip) > position)
    const until = current?.start ?? position

    return (
        byStart(clips)
            .filter((clip) => clip.kind === 'clip' && end(clip) <= until + EPSILON)
            .at(-1) ?? null
    )
}

/** Копия ролика под LIVE. Следующий по расписанию её обрывает. `null` — до него слишком близко. */
export function replayOf(clip: Clip, start: number, clips: readonly Clip[], length: number): Clip | null {
    const until = Math.min(length, nextClip(clips, start)?.start ?? length)
    const duration = Math.min(clip.duration, until - start)

    if (duration < Math.min(MIN_CLIP_SECONDS, clip.duration)) return null
    return { ...clip, id: nextId(), start, duration, out: clip.in + duration }
}

// Оборванные ролики

/** Каким ролик был до обрыва. */
export interface Whole {
    in: number
    out: number
    /** Его элементы, время от начала ролика. */
    layers: Layer[]
}

type Cuts = Record<string, Whole>

const cutKey = (date: string, { source, start, in: from, out }: Clip) =>
    [date, source, ...[start, from, out].map((time) => time.toFixed(1))].join('|')

/** Память браузера об оборванных роликах, одна на все окна: в плейлисте сервера для неё нет места. */
export function createCuts(open: () => Storage = () => localStorage) {
    const keyOf = (channel: number) => `pult-cuts-${channel}`
    const read = (channel: number): Cuts => {
        try {
            const cuts = JSON.parse(open().getItem(keyOf(channel)) ?? '{}')

            return cuts && typeof cuts === 'object' ? cuts : {}
        } catch {
            return {}
        }
    }

    const write = (channel: number, cuts: [string, Whole][]) => {
        try {
            open().setItem(keyOf(channel), JSON.stringify(Object.fromEntries(cuts)))
        } catch {
            // Хранилище закрыто: ролик повторится до места, где его оборвали.
        }
    }

    return {
        find(channel: number, date: string, clip: Clip): Whole | undefined {
            return read(channel)[cutKey(date, clip)]
        },
        remember(channel: number, date: string, clip: Clip, whole: Whole) {
            const key = cutKey(date, clip)
            const others = Object.entries(read(channel)).filter(([item]) => item !== key)

            write(channel, [...others.slice(1 - KEEP_CUTS), [key, whole]])
        },
        /** Меняет путь файла или папки у роликов и картинок. */
        rename(channel: number, from: string, to: string) {
            const cuts = Object.entries(read(channel)).map(([key, whole]): [string, Whole] => {
                const [date, ...rest] = key.split('|')
                const source = rest.slice(0, -3).join('|')
                const path = isInside(source, from) ? to + source.slice(from.length) : source
                const layers = whole.layers.map((layer) => renamePicture(layer, from, to))

                return [[date, path, ...rest.slice(-3)].join('|'), { ...whole, layers }]
            })

            if (cuts.length) write(channel, cuts)
        },
    }
}

// Отмена

/** Остаток ролика с места `at`. */
function restOf(clip: Clip, at: number): Clip {
    const duration = end(clip) - at

    if (clip.kind === 'live') return { ...resizeLive(clip, duration), start: at }
    return { ...clip, start: at, duration, in: clip.out - duration }
}

/**
 * Меняет только будущее: до `at` остаётся то, что вышло по списку `now`, дальше — как в `target`. Ролик, который шёл бы
 * сейчас по `target`, продолжается с того места, где был бы.
 */
export function switchFuture(now: readonly Clip[], target: readonly Clip[], at: number): Clip[] {
    const isSame = (one: Clip, other: Clip) =>
        one.source === other.source && one.start === other.start && one.in === other.in
    const running = target.find((clip) => clip.start < at - EPSILON && end(clip) > at + EPSILON)
    const goesOn = running && now.some((clip) => isSame(clip, running) && end(clip) > at - EPSILON)
    const future = target.flatMap((clip) => {
        if (clip.start >= at - EPSILON) return [clip]
        if (clip !== running) return []
        if (goesOn) return [clip]
        const rest = restOf(clip, at)

        return rest.duration < MIN_REST_SECONDS ? [] : [rest]
    })
    const ids = new Set(future.map(({ id }) => id))
    const past = now.flatMap((clip) => {
        if (clip.start >= at - EPSILON || (goesOn && isSame(clip, running))) return []
        const duration = Math.min(clip.duration, at - clip.start)
        const id = ids.has(clip.id) ? nextId() : clip.id

        return [end(clip) <= at + EPSILON ? { ...clip, id } : { ...clip, id, duration, out: clip.in + duration }]
    })

    return byStart([...past, ...future])
}

/**
 * Какие ролики `switchFuture` разделил. `piece` — новый кусок. `origin` — ролик, от которого он остался: `past` — кусок
 * уже вышел, иначе это продолжение ролика из `target`.
 */
export function splitBySwitch(now: readonly Clip[], target: readonly Clip[], at: number) {
    const isSame = (one: Clip, other: Clip) => cutKey('', one) === cutKey('', other)
    const pieces = switchFuture(now, target, at).filter(
        (clip) => ![...now, ...target].some((other) => isSame(clip, other)),
    )

    return pieces.flatMap((piece) => {
        const past = piece.start < at - EPSILON
        const origin = (past ? now : target).find((clip) =>
            past
                ? clip.source === piece.source && clip.start === piece.start
                : clip.start < at && end(clip) > at + EPSILON,
        )

        return origin ? [{ piece, origin, past }] : []
    })
}

/** Что в эфире на этом месте: файл и секунда в нём. */
export function airAt(clips: readonly Clip[], position: number): string {
    const clip = clips.find(({ start, duration }) => start <= position && start + duration > position)

    return clip ? `${clip.source}|${roundMs(clip.start - clip.in)}` : ''
}
