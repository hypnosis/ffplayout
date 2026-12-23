import {
    type Appointment,
    end,
    isCrowded,
    isOver,
    isOwn,
    type Layer,
    type LayerLook,
    type LayerRecord,
    MAX_SHOWN,
    type PlacedPicture,
    present,
    showsPicture,
    toAppointment,
    toLayer,
    toSettings,
    type Track,
} from './layers.ts'
import { baseName } from './media.ts'
import {
    forgetInHistory,
    type HistoryStep,
    isInside,
    relativeSource,
    renameFillers,
    renameSources,
} from './schedule.ts'

const DAY = 86400
/** Столько пульт хранит прошедшие слои. */
const KEEP_DAYS = 7
/** Столько слой без показа ждёт: его могут дописывать в другом окне. */
const ORPHAN_MS = 3600_000
/** Эти поля сервер дописывает в настройки сам. */
const SERVICE_FIELDS = ['action', 'at', 'layer']

/** Слой, каким его последний раз видели на сервере. Пока у него нет показа, длина нулевая. */
export interface SeenLayer {
    layer: Layer
    settings: Record<string, unknown>
}

export interface LayersState {
    /** Слои, какими они должны быть. */
    layers: Layer[]
    /** Слои, какими их последний раз видели на сервере. */
    base: Record<number, SeenLayer>
    /** Чем слой станет после отправленной команды, пока сервер не ответил. `null` — его не будет. */
    sent: Record<number, SeenLayer | null>
}

/** Правка слоя, которой ещё нет на сервере. */
export interface LayerChange {
    id: number
    want: Layer | null
    seen: SeenLayer | null
    sent?: SeenLayer | null
    /** Когда её сделали, часы браузера в миллисекундах. */
    at?: number
}

export type LayerCommand =
    | { action: 'save'; layer: number; name: string; settings: Record<string, unknown> }
    | { action: 'schedule'; layer: number; appointments: Appointment[] }
    | { action: 'clear'; layer: number }

/** Что осталось сделать со слоем. `draw` — записать с новой картинкой. */
export type LayerTask = 'clear' | 'draw' | 'rename' | 'schedule'

/** Правка слоёв и дорожек. `null` — слоя до или после правки нет. */
export interface LayersStep {
    layers: { id: number; before: Layer | null; after: Layer | null }[]
    /** Дорожки, которые помнит браузер, и своё название «Эфира». Есть, если правка их меняла. */
    tracks?: { before: Track[]; after: Track[] }
    mainName?: { before: string | null; after: string | null }
}

/**
 * Как возвращать элементы: сами по себе, вместе с роликами дня, с роликом в эфире или после «Следующий» и «Предыдущий».
 */
export type RevertMode = 'layers' | 'day' | 'air' | 'jump'

/** Одно действие человека: правка дня, слоёв или того и другого сразу. */
export interface PultStep {
    day?: HistoryStep
    layers?: LayersStep
    /** Номер общего действия: шаги с одним номером отменяются вместе. */
    group?: number
}

/** Сервер возвращает поля в своём порядке, поэтому перед сравнением их сортируем. */
export function contentOf(value: unknown): string {
    return JSON.stringify(value ?? null, (_, item) =>
        item && typeof item === 'object' && !Array.isArray(item)
            ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
            : item,
    )
}

const isSame = (one: unknown, other: unknown) => one === other || contentOf(one) === contentOf(other)

/** Слои пульта из ответа сервера. Чужие и те, которым показ поменяли не здесь, пропускает. */
export function readLayers(records: readonly LayerRecord[], dayStart: number): Record<number, SeenLayer> {
    const seen: Record<number, SeenLayer> = {}

    for (const record of records) {
        const layer = toLayer(record, dayStart)
        if (!isOwn(record) || (!layer && record.appointments?.length)) continue
        const { layer: id, name, settings } = record

        seen[id] = {
            layer: layer ?? {
                id,
                track: Number(settings.z_index) || 0,
                name,
                start: 0,
                duration: 0,
                look: settings.pult as LayerLook,
            },
            settings: Object.fromEntries(Object.entries(settings).filter(([key]) => !SERVICE_FIELDS.includes(key))),
        }
    }
    return seen
}

/** Слой нарисован под другой размер кадра. В старых записях размера нет, их не трогаем. */
export const isOutdated = ({ settings }: SeenLayer, canvas: readonly [number, number]) =>
    settings.canvas !== undefined && !isSame(settings.canvas, canvas)

/**
 * Прежняя картинка слоя, если с тех пор её только переименовали: рисовать заново незачем. `null` — изменилось и другое.
 */
export function samePicture({ look }: Layer, { layer, settings }: SeenLayer, root: string): PlacedPicture | null {
    const { picture } = look
    if (!picture || !isSame({ ...layer.look, picture }, look)) return null
    const { source, position, size, canvas } = settings as unknown as PlacedPicture
    const isFile = relativeSource(source, root) === layer.look.picture?.path

    return { source: isFile ? picture.path : source, position, size, ...(canvas && { canvas }) }
}

/** Следующая команда, чтобы слой на сервере стал таким, как нужно. `null` — он уже такой. */
export function taskFor(want: Layer | undefined, seen: SeenLayer | undefined): LayerTask | null {
    if (!want) return seen ? 'clear' : null
    const { missing } = want
    // Сначала убираем из эфира, остальное потом.
    if (seen?.layer.duration && missing && !seen.layer.missing) return 'schedule'
    if (!seen || seen.layer.track !== want.track || !isSame(seen.layer.look, want.look)) return 'draw'
    // Заглушка записана без места в кадре.
    if (seen.layer.missing && !missing && seen.settings.opacity === 0) return 'draw'
    if (seen.layer.name !== want.name) return 'rename'
    const { start, duration } = seen.layer

    return start !== want.start || duration !== want.duration || seen.layer.missing !== missing ? 'schedule' : null
}

export function clearCommand(layer: number): { command: LayerCommand; after: null } {
    return { command: { action: 'clear', layer }, after: null }
}

/** Записывает слой с новой картинкой. Показ у него остаётся прежний, у нового его ещё нет. */
export function drawCommand(want: Layer, seen: SeenLayer | undefined, picture: PlacedPicture) {
    const settings = toSettings(want, picture)
    const command: LayerCommand = { action: 'save', layer: want.id, name: want.name, settings }
    const { start = 0, duration = 0, missing } = seen?.layer ?? {}

    return { command, after: { layer: { ...present(want), start, duration, ...(missing && { missing }) }, settings } }
}

/** Меняет только название дорожки: с прежними настройками слой в эфире не загружается заново. */
export function renameCommand({ id, name }: Layer, { layer, settings }: SeenLayer) {
    const command: LayerCommand = { action: 'save', layer: id, name, settings }

    return { command, after: { layer: { ...layer, name }, settings } }
}

export function scheduleCommand(want: Layer, { layer, settings }: SeenLayer, dayStart: number) {
    const { id, start, duration, missing } = want
    const command: LayerCommand = { action: 'schedule', layer: id, appointments: [toAppointment(want, dayStart)] }

    return {
        command,
        after: { layer: { ...present(layer), start, duration, ...(missing && { missing }) }, settings },
    }
}

const byId = (layers: readonly Layer[]) => new Map(layers.map((layer) => [layer.id, layer]))

/** Выполняет команду, а если версия слоёв на сервере сменилась, один раз перечитывает её и повторяет. */
export async function retryStale<T>(
    run: () => Promise<T>,
    reread: () => Promise<void>,
    isStale: (error: unknown) => boolean,
): Promise<T> {
    try {
        return await run()
    } catch (error) {
        if (!isStale(error)) throw error
        await reread()
        return run()
    }
}

/** Слои с неотправленными правками и что с ними делать. Удаления первые: они освобождают место на сервере. */
export function pendingTasks({ layers, base }: Pick<LayersState, 'layers' | 'base'>) {
    const wanted = byId(layers)
    const ids = [...new Set([...Object.keys(base).map(Number), ...wanted.keys()])]
    const tasks = ids.flatMap((id) => {
        const task = taskFor(wanted.get(id), base[id])

        return task ? [{ id, task }] : []
    })

    return [...tasks.filter(({ task }) => task === 'clear'), ...tasks.filter(({ task }) => task !== 'clear')]
}

/**
 * Накладывает свежий ответ сервера. Слои без своих правок становятся как на сервере. `foreign` — слои со своими
 * правками, которые на сервере изменил кто-то другой: чью версию оставить, решает человек. `changed` — слои, которые
 * стали другими.
 */
export function mergeServer({ layers, base, sent }: LayersState, server: Record<number, SeenLayer>) {
    const wanted = byId(layers)
    const result: LayersState = { layers: [], base: {}, sent: {} }
    const foreign: Record<number, SeenLayer | null> = {}
    const changed: number[] = []
    const ids = new Set([...wanted.keys(), ...[base, server].flatMap((list) => Object.keys(list).map(Number))])

    for (const id of ids) {
        const want = wanted.get(id)
        const seen = base[id]
        const now = server[id]
        const left = taskFor(want, now) !== null
        const known = isSame(now, seen) || (id in sent && isSame(now, sent[id]))

        if (taskFor(want, seen) !== null && left) {
            if (want) result.layers.push(want)
            if (known) {
                if (now) result.base[id] = now
                continue
            }
            foreign[id] = now ?? null
            if (seen) result.base[id] = seen
            if (id in sent) result.sent[id] = sent[id]!
            continue
        }
        const shown = now?.layer.duration ? now.layer : undefined

        // Слой без показа, о котором здесь не знают, возможно, ещё дописывает другое окно.
        if (now && shown) result.base[id] = now
        if (isSame(want, shown)) {
            if (want) result.layers.push(want)
            continue
        }
        if (shown) result.layers.push(shown)
        changed.push(id)
    }
    return { ...result, foreign, changed }
}

/**
 * Решение человека о слоях, которые изменили на сервере: `mine` оставляет свои правки. Название дорожки, которое здесь не
 * меняли, и тогда берётся с сервера.
 */
export function settleForeign(
    { layers, base, sent }: LayersState,
    foreign: Readonly<Record<number, SeenLayer | null>>,
    choice: 'mine' | 'theirs',
): LayersState {
    const ids = Object.keys(foreign).map(Number)
    const others = <T>(list: Record<number, T>) =>
        Object.fromEntries(Object.entries(list).filter(([id]) => !(Number(id) in foreign))) as Record<number, T>
    const theirs = ids.flatMap((id) => foreign[id] ?? [])
    const renamed = (layer: Layer): Layer => {
        const [seen, now] = [base[layer.id]?.layer, foreign[layer.id]?.layer]
        const isOwn = seen?.name !== layer.name || seen.track !== layer.track || now?.track !== layer.track

        return isOwn ? layer : { ...layer, name: now.name }
    }

    return {
        layers:
            choice === 'mine'
                ? layers.map(renamed)
                : [
                      ...layers.filter(({ id }) => !(id in foreign)),
                      ...theirs.map(({ layer }) => layer).filter(({ duration }) => duration > 0),
                  ],
        base: { ...others(base), ...Object.fromEntries(theirs.map((seen) => [seen.layer.id, seen])) },
        sent: others(sent),
    }
}

// Черновик

export function changesOf(state: LayersState): LayerChange[] {
    const wanted = byId(state.layers)

    return pendingTasks(state).map(({ id }) => ({
        id,
        want: wanted.get(id) ?? null,
        seen: state.base[id] ?? null,
        ...(id in state.sent && { sent: state.sent[id] }),
    }))
}

/** Отмечает, когда сделана каждая правка. У тех, что не изменились с прошлого раза, время прежнее. */
export function stampChanges(changes: readonly LayerChange[], known: readonly LayerChange[], now: number) {
    return changes.map((change) => {
        const old = known.find(({ id }) => id === change.id)

        return { ...change, at: (old && isSame(old.want, change.want) && old.at) || now }
    })
}

/** Правки из черновиков, которые пора взять: на один элемент — самая новая, и только если она новее своей. */
export function newestChanges(
    drafts: readonly { changes: readonly LayerChange[]; savedAt: number }[],
    own: readonly LayerChange[],
): LayerChange[] {
    const times = new Map(own.map(({ id, at = 0 }) => [id, at]))
    const newest = new Map<number, LayerChange>()

    for (const { changes, savedAt } of drafts) {
        for (const change of changes) {
            const { id, at = savedAt } = change
            if (at <= (times.get(id) ?? -Infinity)) continue

            times.set(id, at)
            newest.set(id, { ...change, at })
        }
    }
    return [...newest.values()]
}

/** Берёт правки из черновика вместо того, что есть сейчас. */
export function takeChanges(state: LayersState, taken: readonly LayerChange[]): LayersState {
    const ids = new Set(taken.map(({ id }) => id))
    const base = { ...state.base }
    const sent = { ...state.sent }

    for (const change of taken) {
        delete base[change.id]
        delete sent[change.id]
        if (change.seen) base[change.id] = change.seen
        if (change.sent !== undefined) sent[change.id] = change.sent
    }
    return {
        layers: [...state.layers.filter(({ id }) => !ids.has(id)), ...taken.flatMap(({ want }) => want ?? [])],
        base,
        sent,
    }
}

/** Ждёт ли отправки правка элемента, которому нужен файл. `uses` получает элемент и его картинку на сервере. */
export function awaitsFile(state: LayersState, uses: (layer: Layer, source: unknown) => boolean): boolean {
    return changesOf(state).some(
        ({ want, seen, sent }) =>
            (want && uses(want, '')) || [seen, sent].some((item) => item && uses(item.layer, item.settings.source)),
    )
}

/** Человек что-то изменил в карточке. У нового элемента `origin` нет. */
export const isEdited = ({ layer, origin }: { layer: Layer; origin: Layer | null }) => !origin || !isSame(layer, origin)

// Уборка

/** Картинки, которых нет ни у элементов на сервере, ни среди нужных пульту. */
export function idlePictures(
    files: readonly string[],
    records: readonly LayerRecord[],
    needed: ReadonlySet<string>,
    root: string,
): string[] {
    const shown = new Set(records.map(({ settings }) => relativeSource(String(settings.source ?? ''), root)))

    return files.filter((file) => !shown.has(file) && !needed.has(file))
}

export interface SweepOptions {
    /** Время эфира на оси слоёв. */
    now: number
    /** Часы браузера в миллисекундах: из них сделан номер слоя. */
    clock: number
    dayStart: number
    /** Слои из черновиков, их не трогаем. */
    skip: ReadonlySet<number>
}

export const newLayerId = () => Date.now() * 1000 + Math.floor(Math.random() * 1000)
/** Номера для нескольких новых слоёв сразу: случайные могли бы совпасть. */
export function newLayerIds(): () => number {
    let next = newLayerId()

    return () => next++
}

/** Слои пульта, которые пора убрать: давно прошли или остались без показа после сбоя. */
export function expiredLayers(records: readonly LayerRecord[], { now, clock, dayStart, skip }: SweepOptions): number[] {
    return Object.values(readLayers(records, dayStart))
        .filter(({ layer }) =>
            layer.duration ? isOver(layer, now - KEEP_DAYS * DAY) : clock - layer.id / 1000 > ORPHAN_MS,
        )
        .map(({ layer }) => layer.id)
        .filter((id) => !skip.has(id))
}

/** Дорожки, которые помнит браузер: добавляет те, что опустели после правки. */
export function keepEmptied(kept: Track[], tracks: readonly Track[], layers: readonly Layer[]): Track[] {
    const emptied = tracks.filter(
        ({ id, name }) =>
            !layers.some(({ track }) => track === id) && !kept.some((item) => item.id === id && item.name === name),
    )
    if (!emptied.length) return kept
    return [...kept.filter(({ id }) => !emptied.some((track) => track.id === id)), ...emptied]
}

/** Почему сервер отказал. Его собственный текст английский. */
export function refusalText(status: number, message: string) {
    if (/limit/i.test(message)) return 'на сервере больше нет места для элементов'
    if (/stream copy/i.test(message)) return 'обработка видео выключена'
    return status === 404 ? 'картинки элемента нет на сервере' : 'сервер не принял элемент'
}

/** Почему сервер не показывает элемент. Пусто — он просто ещё не готов. */
export function airProblem(message: string) {
    if (/busy|stopped/i.test(message)) return ''
    if (/limit exceeded/i.test(message)) return `Не выходит в эфир: одновременно уже идут ${MAX_SHOWN} элемента`
    if (/budget|memory/i.test(message)) return 'Не выходит в эфир: серверу не хватает памяти'
    return 'Не выходит в эфир: сервер не смог показать картинку'
}

// Отмена

/** Какие слои изменила правка. */
export function diffLayers(before: readonly Layer[], after: readonly Layer[]): LayersStep['layers'] {
    const [was, now] = [byId(before), byId(after)]

    return [...new Set([...was.keys(), ...now.keys()])]
        .filter((id) => !isSame(was.get(id), now.get(id)))
        .map((id) => ({ id, before: was.get(id) ?? null, after: now.get(id) ?? null }))
}

/**
 * Слои после отмены. Остальные слои не меняются. `aired` — слой уже вышел, и переставлять его поздно, `busy` — его
 * место занято, `crowded` — одновременно вышло бы слишком много. `onAir` — элементы ехали за роликом в эфире, и можно ли
 * его вернуть, уже решило расписание: поставленный с ним элемент, если уже вышел, остаётся.
 */
export function revertLayers(
    layers: readonly Layer[],
    changes: LayersStep['layers'],
    now: number,
    { onAir = false } = {},
): Layer[] | 'aired' | 'busy' | 'crowded' {
    const current = byId(layers)
    const isShownAlready = ({ id, before }: LayersStep['layers'][number]) =>
        !before && current.has(id) && isOver(current.get(id)!, now)
    if (!onAir && changes.some(isShownAlready)) return 'aired'
    const ids = new Set(changes.filter((change) => !isShownAlready(change)).map(({ id }) => id))
    const rest = layers.filter(({ id }) => !ids.has(id))
    const returned: Layer[] = []

    for (const { id, before } of changes) {
        const layer = current.get(id)
        if (!before) continue
        const moved = layer && (layer.start !== before.start || layer.duration !== before.duration)
        // Название слоя зрители не видят, его вернуть можно всегда.
        const changed = layer && !isSame({ ...layer, name: before.name }, before)
        const row = rest.filter(({ track }) => track === before.track)

        if (!onAir && ((changed && isOver(layer, now)) || (moved && isOver(before, now)))) return 'aired'
        if (row.some((item) => item.start < before.start + before.duration && !isOver(item, before.start))) {
            return 'busy'
        }
        // Дорожку могли переименовать в другом окне.
        returned.push({ ...before, name: row[0]?.name ?? before.name })
    }
    const next = [...rest, ...returned]

    return isCrowded(next, layers, ids) ? 'crowded' : next
}

/**
 * То же для шага «поставили ролик под LIVE»: меняется только будущее. Что элемент уже показал к `at`, остаётся на слое
 * отдельным элементом с новым номером из `newId`.
 */
export function switchLayers(
    layers: readonly Layer[],
    changes: LayersStep['layers'],
    at: number,
    newId: () => number,
): Layer[] | 'busy' {
    const time = Math.ceil(at)
    const ids = new Set(changes.map(({ id }) => id))
    const rest = layers.filter(({ id }) => !ids.has(id))
    const current = byId(layers)
    const shown: Layer[] = []
    const future: Layer[] = []

    for (const { id, before } of changes) {
        const layer = current.get(id)
        const returns = before && end(before) > time
        const started = layer && layer.start < time

        if (returns) {
            const start = Math.max(before.start, time)

            // Элемент шёл и продолжает идти: делить его не на что.
            if (started && end(layer) >= time && layer.start === before.start) {
                future.push({ ...before, name: layer.name })
                continue
            }
            future.push({ ...before, start, duration: end(before) - start })
        }
        if (started) {
            shown.push({ ...layer, id: returns ? newId() : id, duration: Math.min(end(layer), time) - layer.start })
        }
    }
    const taken = [...rest, ...shown]
    const busy = future.some((layer) =>
        taken.some((item) => item.track === layer.track && item.start < end(layer) && end(item) > layer.start),
    )

    return busy ? 'busy' : [...taken, ...future]
}

/** Шаг, который вернёт слои из того, к чему ведёт `step`, обратно к тому, что есть сейчас. */
export function reverseLayers(
    { layers, tracks, mainName }: LayersStep,
    now: { layers: readonly Layer[]; mainName: string | null },
): LayersStep {
    const current = byId(now.layers)

    return {
        layers: layers.map(({ id, before }) => ({ id, before: current.get(id) ?? null, after: before })),
        ...(tracks && { tracks: { before: tracks.after, after: tracks.before } }),
        ...(mainName && { mainName: { before: now.mainName, after: mainName.before } }),
    }
}

/** Две правки элементов подряд как одна. */
export function joinChanges(one: LayersStep['layers'], other: LayersStep['layers']): LayersStep['layers'] {
    const layers = new Map(one.map((change) => [change.id, change]))

    for (const change of other) {
        layers.set(change.id, { ...change, before: (layers.get(change.id) ?? change).before })
    }
    return [...layers.values()]
}

/**
 * Элементы там, где они были до правки: день, за роликами которого они поехали, не записан. Что человек с тех пор
 * поменял в них сам, остаётся.
 */
export function returnLayers(layers: readonly Layer[], changes: LayersStep['layers']): Layer[] {
    const back = new Map(changes.map((change) => [change.id, change]))
    const known = byId(layers)
    const kept = layers.flatMap((layer): Layer[] => {
        const change = back.get(layer.id)
        if (!change) return [layer]
        const { before, after } = change
        if (isSame(layer, after)) return before ? [before] : []
        const stands = layer.start === after?.start && layer.duration === after.duration

        return [before && stands ? { ...layer, start: before.start, duration: before.duration } : layer]
    })
    const removed = changes.flatMap(({ id, before, after }) => (before && !after && !known.has(id) ? [before] : []))

    return [...kept, ...removed]
}

function joinLayers(one: LayersStep | undefined, other: LayersStep | undefined): LayersStep | undefined {
    if (!one || !other) return one ?? other
    const tracks = other.tracks && { before: (one.tracks ?? other.tracks).before, after: other.tracks.after }
    const mainName = other.mainName && { before: (one.mainName ?? other.mainName).before, after: other.mainName.after }

    return {
        layers: joinChanges(one.layers, other.layers),
        ...((tracks ?? one.tracks) && { tracks: tracks ?? one.tracks }),
        ...((mainName ?? one.mainName) && { mainName: mainName ?? one.mainName }),
    }
}

/** Последние шаги, не больше `limit`. Правка нескольких дней остаётся или уходит целиком. */
export function lastSteps(steps: readonly PultStep[], limit: number): PultStep[] {
    const kept = steps.slice(-limit)
    const cut = steps.at(-limit - 1)?.group

    return cut === undefined ? kept : kept.filter(({ group }) => group !== cut)
}

/** Собирает правки в один шаг, а правки разных дней — в шаги с общим номером `group`. */
export function joinSteps(steps: readonly PultStep[], group: number): PultStep[] {
    const result: PultStep[] = []

    for (const step of steps) {
        const last = result.at(-1)

        if (!last || (last.day && step.day && last.day.date !== step.day.date)) {
            result.push(step)
            continue
        }
        const layers = joinLayers(last.layers, step.layers)
        const air = step.day?.air ?? last.day?.air
        const day = last.day ?? step.day

        result[result.length - 1] = {
            ...(day && { day: { ...day, ...(air && { air }) } }),
            ...(layers && { layers }),
        }
    }
    return result.length > 1 ? result.map((step) => ({ ...step, group })) : result
}

/**
 * Вычищает из истории удалённый файл или папку. Ролики пропадают вместе с шагами, которые после этого ничего не меняют.
 * Элементы с такой картинкой становятся заглушками: отмена не вернёт в эфир то, чего нет.
 */
export function forgetInSteps(
    steps: readonly PultStep[],
    path: string,
    stateOf: (date: string) => Pick<HistoryStep, 'clips' | 'fillers'>,
): PultStep[] {
    const hide = (layer: Layer | null): Layer | null =>
        layer && showsPicture(layer.look, path) ? { ...layer, missing: true } : layer
    const days = steps.flatMap(({ day }, index) => (day ? [{ ...day, index }] : []))
    const cleaned = new Map(
        forgetInHistory(days, path, stateOf).map(({ index, ...day }) => [index, day as HistoryStep]),
    )

    return steps.flatMap(({ layers: step, group }, index) => {
        const day = cleaned.get(index)
        const layers = step && {
            ...step,
            layers: step.layers.map(({ id, before, after }) => ({ id, before: hide(before), after: hide(after) })),
        }

        return day || layers ? [{ ...(day && { day }), ...(layers && { layers }), ...(group && { group }) }] : []
    })
}

/** Элемент, в котором у картинки сменился путь. */
export function renamePicture<T extends Layer | null>(layer: T, from: string, to: string): T {
    const picture = layer?.look.picture
    if (!layer || !picture || !isInside(picture.path, from)) return layer
    const path = to + picture.path.slice(from.length)

    return {
        ...layer,
        look: { ...layer.look, picture: { path, name: picture.path === from ? baseName(to) : picture.name } },
    }
}

/** Меняет в истории путь файла или папки. */
export function renameInSteps(steps: readonly PultStep[], from: string, to: string): PultStep[] {
    return steps.map(({ day, layers, group }) => ({
        ...(group && { group }),
        ...(day && {
            day: {
                ...day,
                clips: renameSources(day.clips, from, to),
                fillers: renameFillers(day.fillers, from, to),
            },
        }),
        ...(layers && {
            layers: {
                ...layers,
                layers: layers.layers.map(({ id, before, after }) => ({
                    id,
                    before: renamePicture(before, from, to),
                    after: renamePicture(after, from, to),
                })),
            },
        }),
    }))
}
