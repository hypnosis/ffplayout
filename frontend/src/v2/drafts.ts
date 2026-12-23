import { followGaps } from './gapFiller.ts'
import type { SyncState } from './playlistSync.ts'
import { byStart, clipKey, gapsOf, isLocked, withNewIds } from './schedule.ts'
import type { Clip, GapFiller } from './types.ts'

/** Правки дня, которых ещё нет на сервере. Лежат в браузере, пока их не примет сервер. */
export interface Draft extends SyncState {
    date: string
    clips: Clip[]
    fillers: GapFiller[]
    channelName: string
    savedAt: number
}

export interface StoredDraft {
    /** Окно, которое сделало правки. */
    owner: string
    draft: Draft
}

const PREFIX = 'pult-draft'

function parse(text: string | null): Draft | null {
    try {
        const draft = JSON.parse(text ?? 'null')

        return Array.isArray(draft?.clips) && Array.isArray(draft.fillers) && typeof draft.saved === 'string'
            ? draft
            : null
    } catch {
        return null
    }
}

/**
 * Черновики одного окна. У каждого окна свои ключи, поэтому два окна не затирают правки друг друга. `open` может
 * бросить ошибку: браузер бывает настроен не хранить данные сайтов.
 */
export function createDrafts(owner: string, open: () => Storage = () => localStorage) {
    const keyOf = (channel: number, date: string, by = owner) => `${PREFIX}|${channel}|${date}|${by}`

    return {
        /** `false` — положить не удалось, правка живёт только во вкладке. */
        write(channel: number, draft: Draft) {
            try {
                open().setItem(keyOf(channel, draft.date), JSON.stringify(draft))
                return true
            } catch {
                return false
            }
        },
        remove(channel: number, date: string, by = owner) {
            try {
                open().removeItem(keyOf(channel, date, by))
            } catch {
                // Хранилище закрыто, значит, и черновика в нём нет.
            }
        },
        /** Черновики канала от всех окон, сначала старые. Нечитаемые убирает. */
        list(channel: number): StoredDraft[] {
            try {
                const storage = open()
                const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index)!)

                return keys
                    .filter((key) => key.startsWith(`${PREFIX}|${channel}|`))
                    .flatMap((key) => {
                        const draft = parse(storage.getItem(key))

                        if (!draft) storage.removeItem(key)
                        return draft ? [{ owner: key.split('|').at(-1)!, draft }] : []
                    })
                    .sort((a, b) => a.draft.savedAt - b.draft.savedAt)
            } catch {
                return []
            }
        },
    }
}

/** Ролики из хранилища: номера прошлой страницы могли достаться другим роликам. */
export function reviveDraft(draft: Draft): Draft {
    return { ...draft, clips: withNewIds(draft.clips) }
}

type DayContent = Pick<Draft, 'clips' | 'fillers'>

export interface MergeOptions {
    /** Место эфира в этом дне. */
    position: number
    running: boolean
    length: number
    /** Оставить черновик, даже если он налезает на то, что уже идёт: у идущего ролика будет раньше конец. */
    force?: boolean
}

/**
 * Черновик, который устарел, пока не было связи. Прошедшее и то, что идёт сейчас, остаётся как на сервере, из черновика
 * берётся только будущее. `null` — вместе они не помещаются.
 */
export function mergeDraft(
    server: DayContent,
    draft: DayContent,
    { position, running, length, force = false }: MergeOptions,
): DayContent | null {
    const started = (clip: Clip) => isLocked(clip, position, running)
    const own = new Map(draft.clips.map((clip) => [clipKey(clip), clip]))
    const future = draft.clips.filter((clip) => !started(clip))
    let past = server.clips.filter(started).map((clip) => own.get(clipKey(clip)) ?? clip)
    const overlaps = past.some((one) => future.some((other) => overlap(one, other)))

    if (overlaps && !force) return null
    if (overlaps) past = past.flatMap((clip) => cutBefore(clip, future))
    const clips = byStart([...past, ...future])
    const fillers = [
        ...server.fillers.filter((filler) => filler.start < position),
        ...draft.fillers.filter((filler) => filler.start >= position),
    ]

    return { clips, fillers: followGaps(fillers, gapsOf(clips, length)) }
}

/** Ролики черновика, которые не успели: их время прошло, пока не было связи, а на сервере их нет. */
export function missedClips(
    server: Pick<DayContent, 'clips'>,
    draft: Pick<DayContent, 'clips'>,
    { position, running }: Pick<MergeOptions, 'position' | 'running'>,
): Clip[] {
    const known = new Set(server.clips.map(clipKey))

    return draft.clips.filter((clip) => isLocked(clip, position, running) && !known.has(clipKey(clip)))
}

const overlap = (one: Clip, other: Clip) =>
    one.start < other.start + other.duration - 0.001 && other.start < one.start + one.duration - 0.001

function cutBefore(clip: Clip, others: readonly Clip[]): Clip[] {
    const end = Math.min(...others.filter((other) => overlap(clip, other)).map(({ start }) => start))
    if (!Number.isFinite(end)) return [clip]
    const duration = end - clip.start

    return duration > 0 ? [{ ...clip, duration, out: clip.in + duration }] : []
}

/** Что строка состояния говорит о правках и связи. `null` — ничего. */
export type SaveView = 'saved' | 'waiting' | 'refused' | 'offline' | null

export interface SaveFacts {
    online: boolean
    /** Есть правки, которых нет на сервере. */
    unsaved: boolean
    /** Чем кончилась последняя неудачная запись. */
    problem: SaveProblem
    /** Запись на сервер только что удалась. */
    justSaved: boolean
}

/** `link` — сервер не ответил, `refused` — ответил отказом или не выбрана версия. Пусто — всё хорошо. */
export type SaveProblem = '' | 'link' | 'refused'

export function saveView({ online, unsaved, problem, justSaved }: SaveFacts): SaveView {
    if (unsaved && (!online || problem === 'link')) return 'waiting'
    if (!online) return 'offline'
    if (unsaved) return problem === 'refused' ? 'refused' : null
    return justSaved ? 'saved' : null
}
