import { byStart, clipKey, cutByNext, MIN_CLIP_SECONDS, snapStart, snapStep } from './schedule.ts'
import type { Clip } from './types.ts'

const EPSILON = 0.001
const end = (clip: Clip) => clip.start + clip.duration
const clamp = (value: number, from: number, to: number) => Math.min(to, Math.max(from, value))

export interface Range {
    from: number
    to: number
}

/**
 * Где может стоять начало ролика, чтобы он шёл в эфире прямо сейчас. Накрывать можно только прошедшее. С минусом —
 * начался бы вчера. `null` — сейчас идёт другой ролик или до следующего нет места. `over` — ролик сменит тот, что идёт,
 * а следующий его оборвёт.
 */
export function airRange(
    clip: Clip,
    clips: readonly Clip[],
    { position, length, over = false }: { position: number; length: number; over?: boolean },
): Range | null {
    const others = clips.filter(
        (item) => item.id !== clip.id && end(item) > position + EPSILON && !(over && item.start <= position),
    )
    if (others.some((item) => item.start <= position)) return null
    const next = Math.min(length, ...others.map(({ start }) => start))
    const from = position - clip.duration + MIN_CLIP_SECONDS
    if (over) return next - position < Math.min(MIN_CLIP_SECONDS, clip.duration) ? null : { from, to: position }
    const to = Math.min(position, next - clip.duration)

    return from <= to ? { from, to } : null
}

/** Список дня, когда ролик встал на `start` поверх прошедшего: накрытое подрезано или убрано. */
export function placeOnAir(clips: readonly Clip[], clip: Clip, start: number): Clip[] {
    const others = clips.filter((item) => item.id !== clip.id)
    const uncovered = others.flatMap((item) => {
        if (end(item) <= start + EPSILON || item.start >= start + clip.duration - EPSILON) return [item]
        const duration = start - item.start

        return duration > EPSILON ? [{ ...item, duration, out: item.in + duration }] : []
    })

    return byStart([...uncovered, { ...clip, start }])
}

/** То же для ролика, который сменит идущий: первый после `position` выйдет вовремя и оборвёт его. */
export function replaceOnAir(clips: readonly Clip[], clip: Clip, start: number, position: number): Clip[] {
    const later = clips.filter((item) => item.start > position)

    return placeOnAir(clips, cutByNext({ ...clip, start }, later), start)
}

/** Начало ролика в эфире, пока его тащат на `wanted`: место в файле ровное, рядом с прежним местом ролик не двигается. */
export function seekStart(clip: Clip, wanted: number, position: number, tolerance: number, range: Range) {
    if (Math.abs(wanted - clip.start) < tolerance / 2) return clip.start
    const step = snapStep(tolerance)
    const place = Math.round((clip.in + position - wanted) / step) * step

    return clamp(clip.in + position - place, range.from, range.to)
}

/** Начало будущего ролика, который тащат к линии «сейчас» или за неё. `null` — до линии не дотащили. */
export function startOnAir(
    clip: Clip,
    wanted: number,
    clips: readonly Clip[],
    { position, tolerance, range }: { position: number; tolerance: number; range: Range },
): number | null {
    if (wanted > position + tolerance) return null
    const fits = range.to >= position - EPSILON
    if (fits && wanted > position - tolerance) return position
    if (wanted > position) return null
    const start = clamp(snapStart(wanted, clip.duration, clips, tolerance, clip.id), range.from, range.to)

    return start
}

/** Ролики, которые в двух списках выйдут по-разному или есть только в одном. */
export function changedIds(before: readonly Clip[], after: readonly Clip[]): string[] {
    const [was, now] = [before, after].map((clips) => new Map(clips.map((clip) => [clip.id, clipKey(clip)])))

    return [...new Set([...was!.keys(), ...now!.keys()])].filter((id) => was!.get(id) !== now!.get(id))
}
