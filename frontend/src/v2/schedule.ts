import {
    cardName,
    cardTime,
    FILLER_NAME,
    fillerItem,
    followGaps,
    type Gap,
    isFillerItem,
    itemToFiller,
} from './gapFiller.ts'
import type { Clip, ClipSource, GapFiller, OnAir, OnAirStatus, ProgramItem, Segment } from './types.ts'

export const DAY_SECONDS = 86400
/** Подпись брони прямого эфира. Записи без `role` узнаём по ней. */
export const LIVE_TITLE = 'Прямой эфир'

/** Короче миллисекунды — погрешность дробных чисел, а не промежуток. */
const EPSILON = 0.001
/** Шаги прилипания в секундах. Крупный масштаб — мелкий шаг. */
const SNAP_STEPS = [300, 60, 10]
/** За столько секунд правка успевает дойти до сервера. */
const SAVE_SECONDS = 2
const MIN_LIVE_SECONDS = 300
/** Короче ролик не обрезать: на таймлайне его уже не найти. */
export const MIN_CLIP_SECONDS = 5
/** Более короткий остаток сервер пропускает, поэтому рядом с пределом край встаёт ровно на предел. */
export const MIN_REST_SECONDS = 1
/** К этим отметкам прилипает край ролика. */
const EDGE_STEP = 300
const LIVE_SOURCE = /^(rtmps?|rtp|rtsp|srt|udp|tcp|rist):\/\//i

let lastId = 0

export const nextId = () => `clip-${++lastId}`
export const roundMs = (seconds: number) => Math.round(seconds * 1000) / 1000
const end = (segment: Segment) => segment.start + segment.duration

/** Те же ролики под новыми номерами. */
export function withNewIds(clips: readonly Clip[]): Clip[] {
    return clips.map((clip) => ({ ...clip, id: nextId() }))
}

export function byStart<T extends Segment>(clips: readonly T[]): T[] {
    return [...clips].sort((a, b) => a.start - b.start)
}

export function isLive(source: string) {
    return LIVE_SOURCE.test(source)
}

/** Один и тот же файл сервер называет то полным путём, то путём от хранилища. */
export function relativeSource(source: string, root: string) {
    const base = root.replace(/\/+$/, '')

    if (base && source.startsWith(`${base}/`)) return source.slice(base.length + 1)
    return isLive(source) ? source : source.replace(/^\/+/, '')
}

export function isInside(source: string, folder: string) {
    return source === folder || source.startsWith(`${folder}/`)
}

export function displayName(source: string, title?: string | null) {
    if (title) return title
    if (isLive(source)) return LIVE_TITLE
    const file = source.split('/').pop() ?? source

    return file.replace(/(.)\.[^.]+$/, '$1')
}

/** Бронь времени под прямой эфир: файла нет, сервер играет заставку, пока не подключится OBS. */
export function isReservation(clip: Segment) {
    return clip.kind === 'live' && clip.source === ''
}

/** Заставки и пустые элементы сервера, кроме броней, — это промежутки: в клипы не попадают, но сдвигают следующий ролик. */
export function programToClips(program: readonly ProgramItem[], root = ''): Clip[] {
    const clips: Clip[] = []
    let start = 0

    for (const item of program) {
        const duration = Math.max(0, item.out - item.in)

        const reserved = !item.source && (item.role ? item.role === 'live' : item.title === LIVE_TITLE)

        if ((item.source || reserved) && !isFillerItem(item)) {
            const source = relativeSource(item.source, root)
            clips.push({
                id: nextId(),
                kind: reserved || isLive(source) ? 'live' : 'clip',
                name: displayName(source, item.title),
                source,
                start: roundMs(start),
                duration,
                in: item.in,
                out: item.out,
                raw: item,
            })
        }
        start += duration
    }
    return clips
}

/** Промежутки между роликами, от начала до конца дня. */
export function gapsOf(clips: readonly Clip[], length = DAY_SECONDS): Gap[] {
    const gaps: Gap[] = []
    let cursor = 0

    for (const clip of byStart(clips)) {
        if (clip.start - cursor > EPSILON) gaps.push({ start: cursor, end: roundMs(clip.start) })
        cursor = Math.max(cursor, roundMs(end(clip)))
    }
    if (length - cursor > EPSILON) gaps.push({ start: cursor, end: length })
    return gaps
}

const fillerFileName = (source: string) => {
    const time = cardTime(source)

    return time ? cardName(time) : displayName(source)
}

/** Свои заставки дня. Если в одном промежутке их записано несколько, берём первую. */
export function programToFillers(
    program: readonly ProgramItem[],
    root: string,
    clips: readonly Clip[],
    length = DAY_SECONDS,
): GapFiller[] {
    const gaps = gapsOf(clips, length)
    const fillers = new Map<Gap, GapFiller>()
    let start = 0

    for (const item of program) {
        const gap = isFillerItem(item) && gaps.find((one) => start >= one.start - EPSILON && start < one.end - EPSILON)

        if (gap && !fillers.has(gap)) {
            const source = relativeSource(item.source, root)

            fillers.set(gap, itemToFiller(item, source, fillerFileName(source), gap))
        }
        start += Math.max(0, item.out - item.in)
    }
    return [...fillers.values()]
}

/** Хвост дня без своей заставки не дописываем: после последнего ролика сервер сам играет общую. */
export function clipsToProgram(clips: readonly Clip[], fillers: readonly GapFiller[] = []): ProgramItem[] {
    const program: ProgramItem[] = []
    let cursor = 0

    for (const clip of byStart(clips)) {
        const gap = roundMs(clip.start - cursor)

        if (gap > EPSILON) {
            const filler = fillers.find((item) => Math.abs(item.end - clip.start) <= EPSILON)

            if (filler) program.push(fillerItem({ ...filler, start: cursor }))
            else program.push({ source: '', in: 0, out: gap, duration: gap })
            cursor += gap
        }
        program.push({ ...clip.raw, in: clip.in, out: clip.out, ...(isReservation(clip) && { role: 'live' }) })
        cursor += clip.out - clip.in
    }
    const tail = fillers.find((item) => item.end - cursor > EPSILON)

    if (tail) program.push(fillerItem({ ...tail, start: cursor }))
    return program
}

export function createClip(media: ClipSource, start: number): Clip {
    const { source, name, duration, kind } = media
    const raw: ProgramItem = { source, in: 0, out: duration, duration }

    if (kind === 'live' && !source) Object.assign(raw, { title: LIVE_TITLE, role: 'live' })

    return {
        id: nextId(),
        kind,
        name,
        source,
        start,
        duration,
        in: 0,
        out: duration,
        raw,
    }
}

/** Допустимая длина прямого эфира, ближайшая к желаемой: до следующего клипа или конца дня. */
export function liveLength(clip: Clip, wanted: number, clips: readonly Clip[], length = DAY_SECONDS) {
    const next = clips.reduce((edge, item) => (item.start > clip.start ? Math.min(edge, item.start) : edge), length)

    return Math.min(next - clip.start, Math.max(MIN_LIVE_SECONDS, wanted))
}

/** Меняет длину прямого эфира. У ролика длину задаёт файл. */
export function resizeLive(clip: Clip, duration: number): Clip {
    const out = clip.in + duration

    return { ...clip, duration, out, raw: { ...clip.raw, duration: out } }
}

/** Начало ролика такой длины. */
const headOf = (clip: Clip, duration: number): Clip =>
    clip.kind === 'live' ? resizeLive(clip, duration) : { ...clip, duration, out: roundMs(clip.in + duration) }

/** Ролик, который кончается у следующего, если целиком до него не помещается. */
export function cutByNext(clip: Clip, clips: readonly Clip[]): Clip {
    const starts = clips.filter(({ id, start }) => id !== clip.id && start >= clip.start - EPSILON)
    const duration = roundMs(Math.min(...starts.map(({ start }) => start)) - clip.start)

    return duration >= clip.duration - EPSILON ? clip : headOf(clip, duration)
}

/** Список, где один ролик положили поверх других. */
export interface PlacedOver {
    clips: Clip[]
    placed: Clip
    /** Ролик, который он заменил, каким тот был. */
    replaced: Clip | null
}

/**
 * Кладёт ролик на `wanted`. Тот, на который он попал, здесь кончается и назад не возвращается, а следующий выходит
 * вовремя. До следующего слишком близко — ролик встаёт на его начало.
 */
export function placeOver(clips: readonly Clip[], clip: Clip, wanted: number): PlacedOver {
    const others = byStart(clips).filter(({ id }) => id !== clip.id)
    const shortest = Math.min(MIN_CLIP_SECONDS, clip.duration)
    let start = wanted

    for (const item of others) {
        if (item.start > start + EPSILON && item.start - start < shortest - EPSILON) start = item.start
    }
    const replaced = others.find((item) => item.start <= start + EPSILON && end(item) > start + EPSILON) ?? null
    const kept = others.flatMap((item) => {
        if (item !== replaced) return [item]
        const duration = roundMs(start - item.start)

        return duration < Math.min(MIN_CLIP_SECONDS, item.duration) ? [] : [headOf(item, duration)]
    })
    const placed = cutByNext({ ...clip, start }, kept)

    return { clips: byStart([...kept, placed]), placed, replaced }
}

export type ClipEdge = 'start' | 'end'

export const edgeTime = (clip: Segment, edge: ClipEdge) => (edge === 'start' ? clip.start : end(clip))

/**
 * Передвигает один край ролика на ближайшее к `wanted` допустимое время, второй остаётся на месте. Файл не меняется:
 * левый край задаёт, с какой секунды его играть, правый — до какой. Предел — границы файла, соседи и край дня. У ролика
 * в эфире конец не раньше `endAfter`.
 */
export function trimClip(
    clip: Clip,
    edge: ClipEdge,
    wanted: number,
    clips: readonly Clip[],
    { from, length = DAY_SECONDS, endAfter = 0 }: Omit<SlotOptions, 'ignoreId'> & { endAfter?: number },
): Clip {
    const others = clips.filter((item) => item.id !== clip.id)
    const until = end(clip)
    const shortest = Math.min(MIN_CLIP_SECONDS, clip.duration)

    if (edge === 'start') {
        const busy = others.filter((item) => item.start < clip.start).map(end)
        // Ролик может уже стоять раньше `from`: тогда назад его не растянуть, но и с места он не сдвинется.
        const first = Math.min(clip.start, Math.max(clip.start - clip.in, from, ...busy))
        const start = wanted - first < MIN_REST_SECONDS ? first : roundMs(Math.min(wanted, until - shortest))
        if (Math.abs(start - clip.start) <= EPSILON) return clip

        return { ...clip, start, in: roundMs(clip.in + start - clip.start), duration: roundMs(until - start) }
    }
    const file = Math.max(clip.raw.duration, clip.out)
    const busy = others.filter((item) => item.start > clip.start).map((item) => item.start)
    const last = Math.max(until, Math.min(clip.start + file - clip.in, length, ...busy))
    const stop =
        last - wanted < MIN_REST_SECONDS
            ? last
            : roundMs(Math.max(wanted, clip.start + shortest, Math.min(until, endAfter)))
    if (Math.abs(stop - until) <= EPSILON) return clip
    const duration = roundMs(stop - clip.start)

    return { ...clip, duration, out: roundMs(clip.in + duration) }
}

/** Притягивает край к соседям, потом к пяти минутам. Если они дальше `tolerance` секунд, остаётся точная секунда. */
export function snapEdge(wanted: number, clips: readonly Clip[], tolerance: number, ignoreId?: string) {
    const near = (time: number) => Math.abs(time - wanted) < tolerance
    const edges = clips.filter((clip) => clip.id !== ignoreId).flatMap((clip) => [clip.start, end(clip)])
    const [neighbour] = edges.filter(near).sort((a, b) => Math.abs(a - wanted) - Math.abs(b - wanted))
    const mark = Math.round(wanted / EDGE_STEP) * EDGE_STEP

    return neighbour ?? (near(mark) ? mark : Math.round(wanted))
}

export function renameSources(clips: readonly Clip[], from: string, to: string): Clip[] {
    return clips.map((clip) => {
        if (!isInside(clip.source, from)) return clip
        const source = to + clip.source.slice(from.length)

        return {
            ...clip,
            source,
            name: displayName(source, clip.raw.title),
            raw: { ...clip.raw, source },
        }
    })
}

export function renameFillers(fillers: readonly GapFiller[], from: string, to: string): GapFiller[] {
    return fillers.map((filler) => {
        if (!isInside(filler.source, from)) return filler
        const source = to + filler.source.slice(from.length)

        return { ...filler, source, name: displayName(source), raw: { ...filler.raw, source } }
    })
}

/** Клипы вместе с заставкой между ними, от начала до конца дня. */
export function segments(
    clips: readonly Clip[],
    length = DAY_SECONDS,
    fillers: readonly GapFiller[] = [],
): (Clip | Segment)[] {
    const gaps = gapsOf(clips, length).map(({ start, end: until }): Segment => {
        const own = fillers.find((item) => Math.abs(item.start - start) <= EPSILON)
        const { name, source } = own ?? { name: FILLER_NAME, source: '' }

        return { kind: 'filler', name, source, start, duration: until - start, ...(own && { own: true }) }
    })

    return byStart<Clip | Segment>([...clips, ...gaps])
}

/** Имя заставки там, где рядом стоят и ролики. */
export function fillerTitle({ own, name }: Pick<Segment, 'own' | 'name'>) {
    return own ? `${FILLER_NAME} «${name}»` : FILLER_NAME
}

export function segmentIndexAt(list: readonly Segment[], position: number) {
    return list.findIndex((item) => position >= item.start && position < end(item))
}

export interface SlotOptions {
    /** Раньше этого времени ставить нельзя: там прошлое или ролик в эфире. */
    from: number
    /** Здесь ролик должен кончиться. */
    length?: number
    ignoreId?: string
    /** Длина дня. Ролику, который начался до полуночи, хватит и неполного места: после неё он обрывается на следующем. */
    dayLength?: number
    /** Здесь ролик уже должен идти. */
    before?: number
}

/** Ближайшее к желаемому свободное место или `null`, если ролик никуда не помещается. */
export function findSlot(wanted: number, duration: number, clips: readonly Clip[], options: SlotOptions) {
    const { length = DAY_SECONDS, ignoreId, dayLength, before = Infinity } = options
    const shortest = Math.min(MIN_CLIP_SECONDS, duration)
    const busy = byStart(clips).filter((clip) => clip.id !== ignoreId && end(clip) > options.from)
    let from = options.from
    let best: number | null = null
    /** Предлагает начало в свободном месте, не позже `last`. */
    const offer = (last: number) => {
        const latest = Math.min(last, before - shortest)
        const start = Math.max(from, Math.min(wanted, latest))

        if (latest < from - EPSILON) return
        if (best === null || Math.abs(start - wanted) < Math.abs(best - wanted)) best = start
    }

    for (const next of [
        ...busy.map((clip) => ({ start: clip.start, end: end(clip) })),
        { start: length, end: length },
    ]) {
        if (next.start - from >= duration - EPSILON) offer(next.start - duration)
        if (dayLength) {
            const midnight = Math.floor(Math.min(next.start, length - EPSILON) / dayLength) * dayLength

            if (midnight > from && wanted < midnight) offer(midnight - shortest)
        }
        from = Math.max(from, next.end)
    }
    return best
}

/** Первое свободное место не раньше `wanted`. `null` — до конца дня его нет. С `dayLength` ролик может уйти за полночь. */
export function slotAfter(wanted: number, duration: number, clips: readonly Clip[], options: SlotOptions) {
    const { from, length = DAY_SECONDS, dayLength } = options
    let start = Math.max(wanted, from)

    for (const clip of byStart(clips)) {
        if (end(clip) <= start + EPSILON) continue
        if (clip.start - start >= duration - EPSILON || (dayLength && clip.start >= dayLength)) break
        start = end(clip)
    }
    if (dayLength) return start <= dayLength - Math.min(MIN_CLIP_SECONDS, duration) ? start : null
    return length - start >= duration - EPSILON ? start : null
}

export const TOO_SOON = 'Слишком скоро'

/** Почему ролик не встанет на `wanted`. Спрашивают, когда уже известно, что не встанет. */
export function whyMoved(
    wanted: number,
    duration: number,
    clips: readonly Clip[],
    { position, ...limits }: { position: number; length?: number; dayLength?: number },
) {
    if (wanted < position) return 'Это время прошло'
    return slotAfter(wanted, duration, clips, { from: 0, ...limits }) === wanted ? TOO_SOON : 'Занято'
}

/** Шаг ровного времени для масштаба, где `tolerance` секунд почти не видны. */
export function snapStep(tolerance: number) {
    return SNAP_STEPS.find((seconds) => seconds <= tolerance * 10) ?? SNAP_STEPS.at(-1)!
}

/**
 * Притягивает к краям соседей, а если они дальше `tolerance` секунд — к ровному времени. `over` — ролик можно положить
 * поверх соседа, поэтому он прилипает и к его началу.
 */
export function snapStart(
    wanted: number,
    duration: number,
    clips: readonly Clip[],
    tolerance: number,
    ignoreId?: string,
    over = false,
) {
    const step = snapStep(tolerance)
    let best = Math.round(wanted / step) * step
    let distance = tolerance

    for (const clip of clips) {
        if (clip.id === ignoreId) continue
        for (const edge of [end(clip), clip.start - duration, ...(over ? [clip.start] : [])]) {
            if (Math.abs(edge - wanted) < distance) {
                distance = Math.abs(edge - wanted)
                best = edge
            }
        }
    }
    return best
}

/**
 * Начало первой свободной минуты: сейчас или сразу после ролика, который в эфире. `fillerLoop` — длина показа заставки,
 * которая сейчас играет: сервер её не прерывает, и ролик, поставленный раньше, потерял бы начало.
 */
export function earliestStart(clips: readonly Clip[], position: number, running: boolean, fillerLoop = 0) {
    const current = running ? clips.find((clip) => position >= clip.start && position < end(clip)) : undefined

    const from = Math.max(current ? end(current) : 0, fillerLoop ? position + fillerLoop + SAVE_SECONDS : 0)

    return current && from === end(current) ? from : Math.ceil(Math.max(from, position) / 60) * 60
}

export function isLocked(clip: Segment, position: number, running: boolean) {
    return running ? position >= clip.start : position >= end(clip)
}

/** Что пойдёт в эфир вместо убранного ролика и до какого времени. `position` — место без сдвига расписания. */
export function afterRemoval(
    { clips, fillers }: Pick<HistoryStep, 'clips' | 'fillers'>,
    id: string,
    { position, days = {}, length = DAY_SECONDS }: { position: number; days?: AirDays; length?: number },
) {
    const rest = clips.filter((clip) => clip.id !== id)
    const list = segments(rest, length, followGaps(fillers, gapsOf(rest, length)))

    return {
        segment: list[segmentIndexAt(list, position)],
        end: airInterval(list, position, days, length)?.end ?? null,
    }
}

/** Прежний список дня, к которому возвращает «Отменить». */
export interface HistoryStep {
    date: string
    clips: Clip[]
    fillers: GapFiller[]
    /** Шаг изменил то, что в эфире: как и у каких роликов. Пока это в эфире, шаг можно вернуть. `redo` — это возврат. */
    air?: { action: 'remove' | 'trim' | 'play'; ids: string[]; redo?: boolean }
}

/** Шаг, который вернёт день из того, к чему ведёт `step`, обратно к `now`. */
export function reverseStep(
    { date, air }: HistoryStep,
    { clips, fillers }: Pick<HistoryStep, 'clips' | 'fillers'>,
): HistoryStep {
    return { date, clips, fillers, ...(air && { air: { ...air, redo: !air.redo } }) }
}

/** Ролики, которые шаг менял в эфире, если на месте `position` до сих пор они. `now` — ролики дня сейчас. */
export function airOfStep({ clips, air }: HistoryStep, now: readonly Clip[], position: number): string[] {
    if (!air) return []
    const { action, ids, redo = false } = air
    const idAt = (list: readonly Clip[]) => list.find((item) => item.start <= position && end(item) > position)?.id
    const covers = (list: readonly Clip[]) => ids.includes(idAt(list) ?? '')
    // Ролик, который его обрывает, встаёт позже: пока он не начался, в эфире и до правки, и после неё один и тот же.
    if (action === 'trim') return covers(clips) && covers(now) && idAt(clips) === idAt(now) ? ids : []
    // Ролик, которого сейчас в эфире нет, возвращается с того места, где был бы сейчас.
    const returns = redo ? action === 'play' : action === 'remove'
    const onAir = returns ? covers(clips) : covers(now) && (!redo || action === 'remove' || covers(clips))

    return onAir ? ids : []
}

/** Надо ли спросить перед шагом, который меняет эфир. `shifted` — эфир идёт со сдвигом и прыгнет на другое место. */
export function asksOnAir({ air }: HistoryStep, shifted: boolean) {
    if (air?.action === 'remove') return air.redo === true
    return air?.action === 'play' || shifted
}

export interface RevertOptions {
    /** Место эфира в этом дне. */
    position: number
    /** Эфир идёт. Пока он стоит, вышедшим считается только то, чьё время кончилось. */
    running: boolean
    /** Ролики, которые шаг менял в эфире: им можно вернуться, хотя их время уже идёт. */
    onAir?: readonly string[]
}

/** Одинаков у роликов, которые выйдут одинаково. */
export const clipKey = (clip: Clip) => JSON.stringify([clip.kind, clip.source, clip.start, clip.in, clip.out])

/** Можно ли вернуть прежний список: уже вышедшее остаётся на месте, и ничего не появляется там, где эфир уже прошёл. */
export function canRevert(now: readonly Clip[], before: readonly Clip[], options: RevertOptions) {
    const { position, running, onAir = [] } = options
    const isAired = (clip: Clip) => (running ? clip.start < position - EPSILON : end(clip) <= position + EPSILON)
    const keys = (clips: readonly Clip[]) =>
        clips.filter((clip) => isAired(clip) && !onAir.includes(clip.id)).map(clipKey)
    const current = new Set(now.map(clipKey))
    const restored = new Set(before.map(clipKey))

    return keys(now).every((item) => restored.has(item)) && keys(before).every((item) => current.has(item))
}

/** Начало первого места, которое в двух списках дня разное. */
export function firstChange(
    now: Pick<HistoryStep, 'clips' | 'fillers'>,
    before: Pick<HistoryStep, 'clips' | 'fillers'>,
) {
    const items = ({ clips, fillers }: typeof now) =>
        new Map([
            ...clips.map((clip) => [clipKey(clip), clip.start] as const),
            ...fillers.map(({ start, end: until, source }) => [JSON.stringify([start, until, source]), start] as const),
        ])
    const [a, b] = [items(now), items(before)]
    const only = (one: typeof a, other: typeof a) => [...one].flatMap(([key, start]) => (other.has(key) ? [] : [start]))

    return Math.min(...only(a, b), ...only(b, a), DAY_SECONDS)
}

/**
 * Вычищает из отмены удалённый файл или папку. Что стоит в самом дне, остаётся: это уже вышло в эфир. Шаги, которые после
 * этого ничего не меняют, пропадают.
 */
export function forgetInHistory<T extends HistoryStep>(
    history: readonly T[],
    path: string,
    stateOf: (date: string) => Pick<HistoryStep, 'clips' | 'fillers'>,
): T[] {
    const following = new Map<string, string>()
    const signature = ({ clips, fillers }: Pick<HistoryStep, 'clips' | 'fillers'>) =>
        JSON.stringify([
            byStart(clips).map(clipKey),
            fillers.map(({ start, end: until, source }) => [start, until, source]),
        ])
    const result: T[] = []

    for (const step of [...history].reverse()) {
        const now = stateOf(step.date)
        const kept = new Set(now.clips.map((clip) => clip.id))
        const clips = step.clips.filter((clip) => kept.has(clip.id) || !isInside(clip.source, path))
        const fillers = step.fillers.filter((filler) => !isInside(filler.source, path))
        const cleaned = { ...step, clips, fillers }
        const next = following.get(step.date) ?? signature(now)

        if (signature(cleaned) === next) continue
        following.set(step.date, signature(cleaned))
        result.unshift(cleaned)
    }
    return result
}

/** Отрезки завтрашнего дня. `null` — он ещё не загружен. */
export interface AirDays {
    next?: readonly Segment[] | null
}

/** Где начинается запись дня с номером `index`, как их считает сервер. `null` — такой записи в дне нет. */
export function rowStart(clips: readonly Clip[], fillers: readonly GapFiller[], index: number): number | null {
    const program = clipsToProgram(clips, fillers)
    if (!program[index]) return null

    return roundMs(program.slice(0, index).reduce((sum, item) => sum + item.out - item.in, 0))
}

/** Заставка с другим файлом — это уже смена в эфире. */
export const isSameFiller = (one: Segment | undefined, other: Segment | undefined) =>
    one?.kind === 'filler' && other?.kind === 'filler' && one.source === other.source

/**
 * Отрезок расписания до смены в эфире: ролик и заставка через полночь продолжаются. Секунды от начала сегодняшнего дня, завтра —
 * больше `length`. `end: null` — когда смена, неизвестно.
 */
export function airInterval(
    today: readonly Segment[],
    position: number,
    { next = null }: AirDays,
    length = DAY_SECONDS,
): { start: number; end: number | null } | null {
    const index = segmentIndexAt(today, position)
    const slot = today[index]
    if (!slot) return null
    const { start } = slot
    if (slot.kind !== 'filler') return { start, end: Math.min(end(slot), today[index + 1]?.start ?? Infinity) }
    let until: number | null = Math.min(end(slot), today[index + 1]?.start ?? length)

    if (until >= length - EPSILON) {
        const first = next?.[0]

        if (!first) until = null
        else if (isSameFiller(first, slot)) until = end(first) < length - EPSILON ? length + end(first) : null
    }
    return { start, end: until }
}

export interface OnAirContext {
    clips: readonly Clip[]
    fillers?: readonly GapFiller[]
    /** Секунды от начала дня с учётом сдвига расписания. */
    position: number
    root: string
    /** Где в дне запись, которую называет сервер, — по её номеру. `null` — номер не из этого дня. */
    row?: number | null
    length?: number
    days?: AirDays
    /** С какого места в эфире то, что идёт сейчас, вчера — с минусом. `null` — смену не видели. */
    since: number | null
}

/**
 * Что играет сейчас. Главный источник — статус сервера: ролик, поставленный поверх идущей заставки, начнётся только
 * после её повтора. Из расписания берутся начало и длина слота, которых в статусе нет.
 */
export function onAirNow(status: OnAirStatus, context: OnAirContext): OnAir {
    const { clips, fillers, position, root, row = null, length = DAY_SECONDS, days = {}, since } = context
    const list = segments(clips, length, fillers)
    const at = (place: number) => list[segmentIndexAt(list, place)]
    const slot = at(position)
    const source = relativeSource(status.media.source, root)
    const own = isFillerItem(status.media)
    /** Сервер играет заставку: свою или вместо записи, которую играть нечем. */
    const fillerOnAir = !source || own || status.media.is_placeholder === true

    if (status.ingest) {
        const name = status.ingest_listener_name || LIVE_TITLE

        return { kind: 'live', name, source: '', start: position, duration: 0, elapsed: 0, remaining: null }
    }
    /** Время считаем до смены в эфире, а не по длине файла. Без конца длина нулевая. */
    const timing = (place: number) => {
        const { start = place, end: until = null } = airInterval(list, place, days, length) ?? {}

        return {
            start,
            duration: until === null ? 0 : until - start,
            elapsed: position - start,
            remaining: until === null ? null : Math.max(0, until - position),
        }
    }

    /**
     * Заставка могла начаться посреди своего места в расписании: ролик убрали из эфира. Поэтому её начало — то, что видел
     * пульт, а не расписание. Не видел — начало берётся из расписания, а у заставки со вчера его нет.
     */
    const fillerTiming = (place = position) => {
        const planned = timing(place)
        if (since === null)
            return planned.start > 0 ? planned : { ...planned, start: position, duration: 0, elapsed: 0 }
        const start = planned.start > 0 ? Math.max(planned.start, since) : since
        const { remaining } = planned

        return {
            start,
            duration: remaining === null ? 0 : position + remaining - start,
            elapsed: position - start,
            remaining,
        }
    }

    /**
     * Запись по номеру от сервера, а не по часам: на стыке они расходятся. Сразу после правки дня номер бывает старым,
     * поэтому запись должна совпасть с тем, что сервер играет.
     */
    const isPlaying = (item?: Segment) =>
        !!item?.source && item.source === source && (item.kind === 'filler') === fillerOnAir
    const numbered = row === null ? undefined : at(row)
    const found = isPlaying(numbered) ? numbered : isPlaying(slot) ? slot : undefined

    if (found) {
        const name = found.kind === 'filler' ? fillerTitle(found) : found.name
        const place = Math.min(Math.max(position, found.start), end(found) - EPSILON)

        return { ...found, name, ...(found.kind === 'filler' ? fillerTiming(place) : timing(place)) }
    }

    const elapsed = Math.max(0, status.elapsed < -1 ? status.elapsed + DAY_SECONDS : status.elapsed)
    const duration = Math.max(0, status.media.out - status.media.in)

    const fillerName = own ? fillerTitle({ own, name: fillerFileName(source) }) : FILLER_NAME

    // Бронь прямого эфира, к которой никто не подключился, — тоже заставка.
    if (slot && fillerOnAir && (slot.kind === 'filler' || isReservation(slot))) {
        return { kind: 'filler', name: fillerName, source, ...fillerTiming() }
    }
    if (fillerOnAir) {
        // Ролик по расписанию уже должен идти, но сервер доигрывает заставку: сколько ещё, он не сообщает.
        const start = since ?? position

        return {
            kind: 'filler',
            name: fillerName,
            source,
            start,
            duration: 0,
            elapsed: position - start,
            remaining: null,
        }
    }
    return {
        kind: isLive(source) ? 'live' : 'clip',
        name: displayName(source, status.media.title),
        source,
        start: position - elapsed,
        duration,
        elapsed,
        remaining: Math.max(0, duration - elapsed),
    }
}
