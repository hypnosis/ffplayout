import type { DayLink } from './dayLink.ts'
import { followGaps } from './gapFiller.ts'
import type { LayerChange, LayersStep } from './layerSync.ts'
import type { SyncState } from './playlistSync.ts'
import { byStart, clipKey, gapsOf, isLocked, withNewIds } from './schedule.ts'
import type { Clip, GapFiller } from './types.ts'

/** Правки дня, которых ещё нет на сервере. Лежат в браузере, пока их не примет сервер. */
export interface Draft extends SyncState {
    date: string
    clips: Clip[]
    fillers: GapFiller[]
    channelName: string
    /** Правки элементов, которые поехали за роликами и ждут записи дня. */
    follows?: LayersStep['layers']
    /** Правка изменила и другие дни. */
    link?: DayLink | null
    /**
     * Отпечаток дня, который пишется перед этим и своего черновика не имеет. На сервере другой список — эта правка не
     * нужна.
     */
    needs?: string | null
    savedAt: number
}

export interface StoredDraft {
    /** Окно, которое сделало правки. */
    owner: string
    draft: Draft
}

/** Правки слоёв, которых ещё нет на сервере. */
export interface LayersDraft {
    changes: LayerChange[]
    savedAt: number
}

function parseDay(draft: Partial<Draft> | null) {
    return Array.isArray(draft?.clips) && Array.isArray(draft.fillers) && typeof draft.saved === 'string'
}

function parseLayers(draft: Partial<LayersDraft> | null) {
    return Array.isArray(draft?.changes) && draft.changes.every((change) => typeof change?.id === 'number')
}

function parse<T>(text: string | null, isValid: (draft: Partial<T> | null) => boolean): T | null {
    try {
        const draft = JSON.parse(text ?? 'null')

        return isValid(draft) ? draft : null
    } catch {
        return null
    }
}

/**
 * Черновики одного окна. У каждого окна свои ключи, поэтому два окна не затирают правки друг друга. `open` может
 * бросить ошибку: браузер бывает настроен не хранить данные сайтов.
 */
function createStore<T extends { savedAt: number }>(
    prefix: string,
    isValid: (draft: Partial<T> | null) => boolean,
    owner: string,
    open: () => Storage,
) {
    const keyOf = (channel: number, part: string, by = owner) => `${prefix}|${channel}|${part}|${by}`

    return {
        /** `false` — положить не удалось, правка живёт только во вкладке. */
        write(channel: number, part: string, draft: T) {
            try {
                open().setItem(keyOf(channel, part), JSON.stringify(draft))
                return true
            } catch {
                return false
            }
        },
        remove(channel: number, part: string, by = owner) {
            try {
                open().removeItem(keyOf(channel, part, by))
            } catch {
                // Хранилище закрыто, значит, и черновика в нём нет.
            }
        },
        /** Черновики канала от всех окон, сначала старые. Нечитаемые убирает. */
        list(channel: number): { owner: string; draft: T }[] {
            try {
                const storage = open()
                const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index)!)

                return keys
                    .filter((key) => key.startsWith(`${prefix}|${channel}|`))
                    .flatMap((key) => {
                        const draft = parse(storage.getItem(key), isValid)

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

/** Черновики расписания, по одному на день. */
export function createDrafts(owner: string, open: () => Storage = () => localStorage) {
    const { write, remove, list } = createStore<Draft>('pult-draft', parseDay, owner, open)

    return {
        write: (channel: number, draft: Draft) => write(channel, draft.date, draft),
        remove,
        list: (channel: number): StoredDraft[] => list(channel),
    }
}

/** Черновики слоёв, по одному на канал. */
export function createLayerDrafts(owner: string, open: () => Storage = () => localStorage) {
    const { write, remove, list } = createStore<LayersDraft>('pult-layers-draft', parseLayers, owner, open)
    const part = 'layers'

    return {
        write: (channel: number, draft: LayersDraft) => write(channel, part, draft),
        remove: (channel: number, by?: string) => remove(channel, part, by),
        list,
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

/** Ролики черновика, чьё время прошло, пока не было связи, а на сервере ровно таких нет. */
export function lateClips(
    server: Pick<DayContent, 'clips'>,
    draft: Pick<DayContent, 'clips'>,
    { position, running }: Pick<MergeOptions, 'position' | 'running'>,
): Clip[] {
    const known = new Set(server.clips.map(clipKey))

    return draft.clips.filter((clip) => isLocked(clip, position, running) && !known.has(clipKey(clip)))
}

/** Те из них, что в эфир не вышли. Ролик с тем же началом или концом вышел, просто без последней обрезки. */
export function missedClips(server: Pick<DayContent, 'clips'>, late: readonly Clip[]): Clip[] {
    const near = (one: number, other: number) => Math.abs(one - other) <= 0.001
    const isSame = (one: Clip, other: Clip) =>
        one.source === other.source &&
        one.kind === other.kind &&
        (near(one.start, other.start) || near(one.start + one.duration, other.start + other.duration))

    return late.filter((clip) => !server.clips.some((other) => isSame(clip, other)))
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
