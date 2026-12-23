import type { LayersStep } from './layerSync.ts'
import { byStart, clipKey, withNewIds } from './schedule.ts'
import type { Clip, GapFiller } from './types.ts'

const EPSILON = 0.001

/** Что правка сделала с одним днём. */
export interface DayEdit {
    removed: Clip[]
    added: Clip[]
    /** Свои заставки, которым не осталось места. */
    fillers: GapFiller[]
}

/** Правка, которая меняет несколько дней. Дни пишутся по очереди, а решение по одному из них действует на все. */
export interface DayLink {
    /** Дня здесь нет — его уже изменили на сервере, и возвращать нечего. */
    edits: Record<string, DayEdit>
    /** Дни, которые сервер ещё не принял, по порядку. */
    left: string[]
    /** Элементы, которые поехали за роликами. */
    layers: LayersStep['layers']
}

const without = <T extends Clip>(clips: readonly T[], others: readonly Clip[]) => {
    const keys = new Set(others.map(clipKey))

    return clips.filter((clip) => !keys.has(clipKey(clip)))
}

export const NO_EDIT: DayEdit = { removed: [], added: [], fillers: [] }

export function editOf(
    was: { clips: readonly Clip[]; fillers: readonly GapFiller[] },
    now: { clips: readonly Clip[]; fillers: readonly GapFiller[] },
): DayEdit {
    // Заставка тянется за промежутком, но один край у неё прежний.
    const isKept = ({ source, start, end }: GapFiller) =>
        now.fillers.some((item) => item.source === source && (item.start === start || item.end === end))

    return {
        removed: without(was.clips, now.clips),
        added: without(now.clips, was.clips),
        fillers: was.fillers.filter((filler) => !isKept(filler)),
    }
}

/** Две правки дня подряд как одна. */
export function joinEdits(one: DayEdit, other: DayEdit): DayEdit {
    const removed = [...one.removed, ...without(other.removed, one.added)]
    const added = [...without(one.added, other.removed), ...other.added]

    return {
        removed: without(removed, added),
        added: without(added, removed),
        fillers: [...one.fillers, ...other.fillers],
    }
}

/**
 * Список дня без правки, остальные ролики на месте. Если ролик с тех пор изменили, он уже вышел (`isOver`) или прежнее
 * место занято, он остаётся как есть, и `whole` — `false`.
 */
export function undoEdit(now: readonly Clip[], { removed, added }: DayEdit, isOver: (clip: Clip) => boolean) {
    const gone = without(added, now)
    const stuck = new Set([...gone, ...added.filter(isOver), ...removed.filter(isOver)].map(({ source }) => source))
    const isFree = ({ source }: Clip) => !stuck.has(source)

    while (true) {
        const kept = without(now, added.filter(isFree))
        const back = removed.filter(isFree)
        const blocked = back.filter((clip) => kept.some((other) => overlap(clip, other)))

        if (!blocked.length) return { clips: byStart([...kept, ...withNewIds(back)]), whole: !stuck.size }
        for (const { source } of blocked) stuck.add(source)
    }
}

/**
 * То же для дня `date` из общей правки. День, который сервер ещё не принял, возвращается целиком: в эфире этой правки не
 * было.
 */
export function undoLinked(
    now: readonly Clip[],
    { edits, left }: DayLink,
    date: string,
    isOver: (clip: Clip) => boolean,
) {
    return undoEdit(now, edits[date] ?? NO_EDIT, left.includes(date) ? () => false : isOver)
}

/** Ролики прошедшего дня `date`, которые правка убирала, а сервер её не принял: они остались на прежнем месте. */
export function keptClips(link: DayLink | null | undefined, date: string): Clip[] {
    return link?.left.includes(date) ? (link.edits[date]?.removed ?? []) : []
}

const overlap = (one: Clip, other: Clip) =>
    one.start < other.start + other.duration - EPSILON && other.start < one.start + one.duration - EPSILON

/** Какого дня ждёт день `date`. `null` — его можно писать. */
export function waitsFor(link: DayLink | null | undefined, date: string): string | null {
    const [first] = link?.left ?? []

    return first !== undefined && first !== date && link!.left.includes(date) ? first : null
}
