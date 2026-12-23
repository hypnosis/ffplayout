import { daysBetween, shiftDay } from './format.ts'
import { byStart, clipKey, MIN_REST_SECONDS, nextId, resizeLive, roundMs } from './schedule.ts'
import type { Clip } from './types.ts'

const EPSILON = 0.001
/** Настолько части ролика могут не сойтись: сервер складывает длины дробными числами. */
const SEAM = 0.01

export type Days = Readonly<Record<string, { clips: readonly Clip[] }>>

/** Ролик целиком. Сервер хранит его по частям, по одной на день. */
export interface Joined {
    /** Время — от начала дня `date`. Номер — как у первой части. */
    clip: Clip
    /** День, где ролик начинается. */
    date: string
    parts: { date: string; id: string }[]
}

const end = ({ start, duration }: Clip) => start + duration

/** `tail` в начале дня продолжает `head`, который кончился в полночь. */
function continues(head: Clip, tail: Clip, length: number) {
    const touch = Math.abs(end(head) - length) <= SEAM && tail.start <= SEAM
    if (!touch || head.kind !== tail.kind || head.source !== tail.source) return false

    // У прямого эфира места в файле нет.
    return head.kind === 'live' ? head.name === tail.name : Math.abs(tail.in - head.out) <= SEAM
}

interface Place {
    whole: Joined
    part: Clip
}

/** Ролики всех дней по порядку, через полночь — одним куском. В день `apart` ролики не заходят. */
export function joinDays(days: Days, length: number, apart?: string): Joined[] {
    const list: Joined[] = []
    /** Последняя часть прошлого дня. */
    let last = null as Place | null
    let previous = ''

    for (const date of Object.keys(days).sort()) {
        const before: Place | null = previous && date !== apart && shiftDay(previous, 1) === date ? last : null

        last = null
        previous = date
        for (const [index, part] of byStart(days[date]!.clips).entries()) {
            const place = { date, id: part.id }

            if (index === 0 && before && continues(before.part, part, length)) {
                const { whole }: Place = before
                const duration = roundMs(whole.clip.duration + part.duration)

                whole.clip =
                    part.kind === 'live' ? resizeLive(whole.clip, duration) : { ...whole.clip, duration, out: part.out }
                whole.parts.push(place)
                last = { whole, part }
                continue
            }
            const whole: Joined = { clip: part, date, parts: [place] }

            list.push(whole)
            last = { whole, part }
        }
    }
    return list
}

/** Ролик в секундах от начала другого дня: вчерашний начинается с минусом. */
export function clipFrom({ clip, date }: Pick<Joined, 'clip' | 'date'>, day: string, length: number): Clip {
    const shift = daysBetween(day, date) * length

    return shift ? { ...clip, start: clip.start + shift } : clip
}

/** Ролики, которые идут в этот день, целиком. */
export function clipsOn(joined: readonly Joined[], date: string, length: number): Clip[] {
    return joined
        .filter(({ parts }) => parts.some((part) => part.date === date))
        .map((whole) => clipFrom(whole, date, length))
}

/** День, где ролик показан и где его меняют. Начало вышло вчера — это уже сегодня. */
export function homeOf({ date, parts }: Joined, today: string | null): string {
    return parts.filter((part) => today !== null && part.date <= today).at(-1)?.date ?? date
}

/** День, где ролик начинается, и ролик в его секундах. */
export function startDay(clip: Clip, date: string, length: number): { clip: Clip; date: string } {
    const shift = Math.floor((clip.start + EPSILON) / length)

    return { clip: shift ? { ...clip, start: clip.start - shift * length } : clip, date: shiftDay(date, shift) }
}

/** Части ролика по дням. Слишком короткую часть сервер пропустил бы, поэтому её нет. */
function piecesOf(clip: Clip, date: string, length: number): { date: string; clip: Clip }[] {
    const first = Math.floor((clip.start + EPSILON) / length)
    const last = Math.max(first, Math.ceil((end(clip) - EPSILON) / length) - 1)
    if (first === last) return [startDay(clip, date, length)]
    const pieces = Array.from({ length: last - first + 1 }, (_, index) => {
        const from = (first + index) * length
        const start = Math.max(clip.start, from)
        const duration = roundMs(Math.min(end(clip), from + length) - start)
        const own = { ...clip, start: roundMs(start - from) }
        const inside = roundMs(clip.in + start - clip.start)

        return {
            date: shiftDay(date, first + index),
            clip:
                clip.kind === 'live'
                    ? resizeLive({ ...own, in: 0 }, duration)
                    : { ...own, duration, in: inside, out: roundMs(inside + duration) },
        }
    })

    return pieces.filter((piece) => piece.clip.duration >= MIN_REST_SECONDS)
}

/** Файл не доиграл до конца: продолжение может стоять в следующем дне. */
const goesOn = ({ kind, out, raw }: Clip) => kind === 'live' || !raw.duration || out < raw.duration - SEAM
/** Начинается не с начала файла: первая часть может стоять в прошлом дне. */
const isTail = (clip: Clip) => clip.kind === 'live' || clip.in > SEAM

/**
 * День, без которого правку делать нельзя: он сам меняется или в нём может лежать другая часть ролика. `null` — все
 * загружены.
 */
export function missingDay(
    days: Days,
    next: readonly { date: string; clips: readonly Clip[] }[],
    { length, today }: { length: number; today: string | null },
): string | null {
    for (const { date, clips } of next) {
        if (!days[date]) return date
        const kept = new Set(clips.map(keyOf))
        const [yesterday, tomorrow] = [shiftDay(date, -1), shiftDay(date, 1)]

        for (const clip of days[date].clips) {
            if (kept.has(keyOf(clip))) continue
            if (!days[tomorrow] && Math.abs(end(clip) - length) <= SEAM && goesOn(clip)) return tomorrow
            // Вышедшая часть остаётся на месте в любом случае.
            const isOver = today !== null && yesterday < today
            if (!days[yesterday] && !isOver && clip.start <= SEAM && isTail(clip)) return yesterday
        }
    }
    return null
}

const keyOf = (clip: Clip) => `${clip.id} ${clipKey(clip)}`

/**
 * Дни, которые изменятся, если вместо роликов `before` станут `after`. Время в обоих списках — от начала дня `date`.
 * Ролик через полночь ложится в дни по частям. Дни до `today` уже вышли и не меняются.
 */
export function cutDays(
    days: Days,
    before: readonly Clip[],
    after: readonly Clip[],
    { date, length, today }: { date: string; length: number; today: string | null },
): Map<string, Clip[]> {
    const parts = new Map(joinDays(days, length).map((whole) => [whole.clip.id, whole.parts]))
    const [was, now] = [before, after].map((clips) => new Set(clips.map(keyOf)))
    const isOver = (day: string) => today !== null && day < today
    const changed = new Map<string, Clip[]>()
    const listOf = (day: string) => changed.get(day) ?? [...(days[day]?.clips ?? [])]

    for (const clip of before) {
        if (now!.has(keyOf(clip))) continue
        for (const part of parts.get(clip.id) ?? []) {
            if (isOver(part.date)) continue
            changed.set(
                part.date,
                listOf(part.date).filter(({ id }) => id !== part.id),
            )
        }
    }
    for (const clip of after) {
        if (was!.has(keyOf(clip))) continue
        const pieces = piecesOf(clip, date, length)
        const own = parts.get(clip.id) ?? []
        /** Номер ролика остаётся у первой части. Она уже вышла — он занят ею. */
        const leads = ![...own.slice(0, 1), ...pieces.slice(0, 1)].some((part) => isOver(part.date))

        for (const [index, piece] of pieces.entries()) {
            if (isOver(piece.date)) continue
            const old = own.find((part) => part.date === piece.date)?.id
            const first = leads && index === 0
            const id = first ? clip.id : old !== undefined && !(leads && old === clip.id) ? old : nextId()

            changed.set(piece.date, [...listOf(piece.date), { ...piece.clip, id }])
        }
    }
    for (const [day, clips] of changed) {
        const list = (items: readonly Clip[]) => byStart(items).map(clipKey).join()

        if (days[day] && list(clips) === list(days[day].clips)) changed.delete(day)
        else changed.set(day, byStart(clips))
    }
    return changed
}
