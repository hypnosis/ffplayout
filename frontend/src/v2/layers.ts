import { clockText, daysBetween, shiftDay } from './format.ts'
import type { IconName } from './icons.ts'
import { isInside } from './schedule.ts'
import { snapsOf } from './snap.ts'
import type { RibbonPoint } from './timeline.ts'

/** Короче слой не сделать. */
export const MIN_LAYER_SECONDS = 5
/** Столько длится слой, поставленный нажатием. */
export const NEW_LAYER_SECONDS = 30
/** Шаг, с которым слой ставят и протягивают. */
export const PLACE_STEP = 5
export const MAX_NAME_LENGTH = 60
/** Во скольких роликах в каждую сторону ищем свободное место для элемента, который тащат. */
const NEAR_SPANS = 6
export const MAX_TEXT_LENGTH = 60
/** Столько элементов сервер показывает одновременно. */
export const MAX_SHOWN = 32
/** Папка картинок, которые пульт рисует для слоёв сам. */
export const OVERLAY_FOLDER = '00-assets/overlays'
/** Картинки одного канала: хранилище у каналов бывает общее. */
export const overlayFolder = (channel: number) => `${OVERLAY_FOLDER}/${channel}`

const DAY = 86400
/** Начало оси, по которой считаются времена слоёв. */
const ORIGIN = '1970-01-01'
const FADE_SECONDS = 0.4
const MAIN_NAME = 'Эфир'

/**
 * Слова на экране другие: полоса над эфиром там «слой», здесь `Track`, а картинка, текст или фигура на ней — «элемент»,
 * здесь `Layer`, как на сервере.
 */
export type LayerKind = 'graphic' | 'text' | 'shape'
export type ShapeKind = 'rect' | 'circle' | 'line'
/** На чём стоит текст. */
export type PlateKind = 'rect' | 'circle' | 'none'
export type LineTip = 'none' | 'arrow' | 'dot'

/** Концы линии в процентах кадра. Толщина в единицах, которых в ширине кадра 160. */
export interface LayerLine {
    x1: number
    y1: number
    x2: number
    y2: number
    width: number
    start: LineTip
    end: LineTip
}

/**
 * Чем слой нарисован. Место и размер в процентах кадра. У текста `w` задаёт размер букв, у графики высота следует из
 * картинки, у линии место задают концы. Прежний текст, картинка и фигура остаются и после смены типа.
 */
export interface LayerLook {
    kind: LayerKind
    x: number
    y: number
    w: number
    h: number
    color: string | null
    text: string | null
    /** Нет — прямоугольник. Фигуру `shape` текст не трогает: она вернётся вместе с типом. */
    plate?: PlateKind
    shape: ShapeKind | null
    line: LayerLine | null
    /** Картинка из «Медиа»: путь от корня хранилища и имя файла. */
    picture: { path: string; name: string } | null
}

/** Слой на дорожке. Время в секундах по оси `layerTime`, целое. */
export interface Layer {
    id: number
    /** Номер дорожки: больше — выше. */
    track: number
    /** Название дорожки, его хранит каждый её слой. */
    name: string
    start: number
    duration: number
    look: LayerLook
    /** Картинку удалили из «Медиа»: на слое заглушка, в эфир элемент не выходит. */
    missing?: true
}

export interface Track {
    id: number
    name: string
}

/** Свободное место, которое выбрали на дорожке. Без `end` слой встаёт на `NEW_LAYER_SECONDS`. */
export interface LayerPlace {
    track: number
    start: number
    end?: number
}

/** Отрезок, в котором можно ставить слои: от LIVE до конца ленты. */
export interface TimeLimits {
    from: number
    to: number
}

export interface Appointment {
    enabled: boolean
    date: string | null
    start_time: string
    end_time: string | null
    duration_seconds: number | null
    weekdays: number[]
    start_date: string | null
    end_date: string | null
}

/** Слой в ответе сервера. */
export interface LayerRecord {
    layer: number
    name: string
    settings: Record<string, unknown>
    appointments?: Appointment[]
    error?: string | null
}

export interface LayersStatus {
    revision: number
    /** Ширина и высота кадра эфира в пикселях. */
    canvas: [number, number]
    timezone: string
    layers: LayerRecord[]
}

/** Готовая картинка слоя: файл на сервере и место в пикселях кадра. */
export interface PlacedPicture {
    source: string
    position: [number, number]
    size: [number, number]
    /** Кадр эфира, для которого посчитаны место и размер. */
    canvas?: [number, number]
}

// Время

export const end = ({ start, duration }: Pick<Layer, 'start' | 'duration'>) => start + duration

/** Время места на ленте. Времена разных дней можно сравнивать и вычитать. */
export function layerTime({ date, seconds }: RibbonPoint) {
    return daysBetween(ORIGIN, date) * DAY + seconds
}

export function layerPoint(time: number): RibbonPoint {
    const days = Math.floor(time / DAY)

    return { date: shiftDay(ORIGIN, days), seconds: time - days * DAY }
}

export const isOver = (layer: Layer, now: number) => end(layer) <= now
export const isShown = (layer: Layer, now: number) => layer.start <= now && end(layer) > now

// Сервер

const isLook = (value: unknown): value is LayerLook =>
    typeof value === 'object' && value !== null && ['graphic', 'text', 'shape'].includes((value as LayerLook).kind)

/** Слой поставил пульт. Остальные он не показывает и не меняет. */
export const isOwn = ({ settings }: LayerRecord) => isLook(settings.pult)

function secondsOf(time: string): number {
    const [hours = 0, minutes = 0, seconds = 0] = time.split(':').map(Number)

    return hours * 3600 + minutes * 60 + Math.floor(seconds)
}

/** Первый показ слоя из ответа сервера. `null` — чужой или ещё без времени показа. `dayStart` — начало эфирного дня в секундах. */
export function toLayer(record: LayerRecord, dayStart: number): Layer | null {
    const { layer: id, name, settings, appointments = [] } = record
    const { enabled, date, start_time, end_time, duration_seconds } = appointments[0] ?? {}
    if (!isOwn(record) || !date || !start_time) return null
    const clock = secondsOf(start_time)
    // Старый интерфейс задаёт конец вместо длины; конец раньше начала — уже следующий день.
    const duration = duration_seconds ?? (end_time ? (secondsOf(end_time) - clock + DAY) % DAY : 0)
    if (!duration) return null

    return {
        id,
        track: Number(settings.z_index) || 0,
        name,
        start: layerTime({ date, seconds: clock - dayStart }),
        duration,
        look: settings.pult as LayerLook,
        ...(enabled === false && { missing: true }),
    }
}

/** Показ слоя по часам канала: после полуночи дата уже следующая. */
export function toAppointment(
    { start, duration, missing }: Pick<Layer, 'start' | 'duration' | 'missing'>,
    dayStart: number,
): Appointment {
    const { date, seconds } = layerPoint(start + dayStart)

    return {
        enabled: !missing,
        date,
        start_time: clockText(seconds),
        end_time: null,
        duration_seconds: duration,
        weekdays: [],
        start_date: null,
        end_date: null,
    }
}

export function toSettings(
    { track, look, missing }: Pick<Layer, 'track' | 'look' | 'missing'>,
    { source, position, size, canvas }: PlacedPicture,
) {
    return {
        source,
        position,
        size,
        opacity: missing ? 0 : 1,
        z_index: track,
        fade_in: FADE_SECONDS,
        fade_out: FADE_SECONDS,
        pult: look,
        ...(canvas && { canvas }),
    }
}

/** Имя картинки, которую нарисовал пульт. `print` — отпечаток содержимого, шестнадцатеричный. */
export const overlayName = (print: string) => `layer-${print}.png`
/** Картинку нарисовал пульт. Файлы, которые в эту папку положил человек, он не удаляет. */
export const isOverlayName = (name: string) => /^layer-[0-9a-f]{16,}\.png$/.test(name)

/** Тот же элемент с картинкой: показ снова включён. */
export function present({ id, track, name, start, duration, look }: Layer): Layer {
    return { id, track, name, start, duration, look }
}

/** Место в кадре для заглушки: картинки нет, рисовать нечего. */
export const blankPicture = ({ picture }: LayerLook): PlacedPicture => ({
    source: picture?.path ?? `${OVERLAY_FOLDER}/missing.png`,
    position: [0, 0],
    size: [2, 2],
})

/** Элемент показывает картинку из этого файла или из этой папки. */
export const showsPicture = ({ kind, picture }: LayerLook, path: string) =>
    kind === 'graphic' && !!picture && isInside(picture.path, path)

// Дорожки

/** Дорожки сверху вниз: из слоёв и сохранённые в браузере. Название слоёв важнее сохранённого. */
export function tracksOf(layers: readonly Layer[], kept: readonly Track[]): Track[] {
    const names = new Map(kept.map(({ id, name }) => [id, name]))

    for (const { track, name } of [...layers].sort((a, b) => b.id - a.id)) names.set(track, name)
    return [...names].map(([id, name]) => ({ id, name })).sort((a, b) => b.id - a.id)
}

/** Новая дорожка: номер выше всех, название с первым свободным числом. */
export function newTrack(tracks: readonly Track[]): Track {
    let number = 1

    while (tracks.some(({ name }) => name === `Слой ${number}`)) number++
    return { id: Math.max(0, ...tracks.map(({ id }) => id)) + 1, name: `Слой ${number}` }
}

/** Правка списка дорожек поверх `now`: его могло изменить другое окно. Удалённую там дорожку не возвращает. */
export function changeTracks(now: readonly Track[], before: readonly Track[], after: readonly Track[]): Track[] {
    const find = (tracks: readonly Track[], id: number) => tracks.find((track) => track.id === id)
    const removed = before.filter(({ id }) => !find(after, id))
    const changed = after.filter(({ id, name }) => {
        const old = find(before, id)

        return old ? old.name !== name && find(now, id) : true
    })
    const touched = [...removed, ...changed]

    return [...now.filter(({ id }) => !find(touched, id)), ...changed]
}

export const mainTrackName = (name: string | null) => name || MAIN_NAME

// Места на дорожке

const on = (layers: readonly Layer[], track: number) => layers.filter((layer) => layer.track === track)
const clamp = (value: number, from: number, to: number) => Math.min(to, Math.max(from, value))

/** Границы роликов для элементов. Пустой список — границ нет. */
export type Spans = readonly TimeLimits[]

/** Ролик, над которым это время. На стыке роликов с долями секунды — следующий, после всех границ нет. */
const spanAt = (spans: Spans, time: number): TimeLimits =>
    spans.find(({ to }) => time < to) ?? { from: -Infinity, to: Infinity }

/** Сколько секунд элемент стоит внутри этих границ. */
export const overlap = (layer: Layer, { from, to }: TimeLimits) =>
    Math.min(end(layer), to) - Math.max(layer.start, from)

/** Над чем из `items` стоит элемент. Стоит через границу — над тем, где его больше. */
export function mostUnder<T>(layer: Layer, items: readonly T[], limitsOf: (item: T) => TimeLimits): T | null {
    const size = (item: T) => overlap(layer, limitsOf(item))

    return items.reduce<T | null>((best, item) => (size(item) > (best ? size(best) : 0) ? item : best), null)
}

/** Границы ролика под элементом. */
const spanOf = (layer: Layer, spans: Spans): TimeLimits =>
    mostUnder(layer, spans, (span) => span) ?? { from: -Infinity, to: Infinity }

/** Элемент, обрезанный по границе своего ролика. */
export function cropToSpan(layer: Layer, spans: Spans): Layer {
    const { from, to } = spanOf(layer, spans)
    const start = Math.max(layer.start, from)
    const duration = Math.min(end(layer), to) - start

    return duration === layer.duration || duration < MIN_LAYER_SECONDS ? layer : { ...layer, start, duration }
}

/** Свободный отрезок дорожки вокруг `time` в границах ролика. `null` — там стоит слой. */
export function roomAt(
    layers: readonly Layer[],
    track: number,
    time: number,
    limits: TimeLimits,
    spans: Spans = [],
): TimeLimits | null {
    const row = on(layers, track)
    const span = spanAt(spans, time)

    if (time < limits.from || time >= limits.to || time < span.from) return null
    if (row.some((layer) => layer.start <= time && end(layer) > time)) return null
    return {
        from: Math.max(limits.from, span.from, ...row.filter((layer) => end(layer) <= time).map(end)),
        to: Math.min(limits.to, span.to, ...row.filter(({ start }) => start > time).map(({ start }) => start)),
    }
}

/** Куда встанет слой, если нажать на `time`. `null` — ставить нельзя. */
export function spotAt(
    layers: readonly Layer[],
    track: number,
    time: number,
    limits: TimeLimits,
    spans: Spans = [],
): number | null {
    const { from, to } = spanAt(spans, time)
    const step = Math.round(time / PLACE_STEP) * PLACE_STEP
    const start = Math.max(from, Math.min(step, to - MIN_LAYER_SECONDS, limits.to - MIN_LAYER_SECONDS))
    const room = roomAt(layers, track, start, limits, spans)

    return room && room.to - start >= MIN_LAYER_SECONDS ? start : null
}

/** Куда прилипают элементы: края остальных элементов на всех слоях и границы роликов. */
export const snapTargets = (rest: readonly Layer[], spans: Spans): number[] => [
    ...rest.flatMap((layer) => [layer.start, end(layer)]),
    ...spans.flatMap(({ from, to }) => [from, to]),
]

/** Время, к которому прилип край: его вели в `wanted`, а встал он в `placed`. `null` — не прилип. */
export function snappedTo(
    wanted: readonly number[],
    placed: readonly number[],
    targets: readonly number[],
    tolerance: number,
): number | null {
    const known = new Set(targets)
    const stuck = placed.flatMap((time, index) => (known.has(time) ? snapsOf([wanted[index]!], [time], tolerance) : []))

    return stuck.sort((a, b) => Math.abs(a.shift) - Math.abs(b.shift))[0]?.target ?? null
}

/** Ближайшая к `time` цель внутри `room`. `null` — рядом ничего нет. */
export const snapInside = (time: number, { from, to }: TimeLimits, targets: readonly number[], tolerance: number) =>
    snapsOf([time], targets, tolerance).find(({ target }) => target >= from && target <= to)?.target ?? null

/** Линия прилипания у места, которое протягивают до `time`. `stuck` — цель, к которой прилипло место нажатия. */
export function stretchLine(
    span: { start: number; end: number },
    time: number,
    stuck: number | null,
    targets: readonly number[],
    tolerance: number,
): number | null {
    const edges = [span.start, span.end]

    return snappedTo([time, time], edges, targets, tolerance) ?? edges.find((edge) => edge === stuck) ?? null
}

/** Отрезок, который протянули от `anchor` до `time` по свободному месту `room`. */
export function stretchTo(
    anchor: number,
    time: number,
    room: TimeLimits,
    targets: readonly number[] = [],
    tolerance = 0,
): { start: number; end: number } {
    const step = clamp(Math.round(time / PLACE_STEP) * PLACE_STEP, room.from, room.to)
    const other = snapInside(time, room, targets, tolerance) ?? step
    const start = Math.min(anchor, other)
    const finish = Math.max(anchor, other)

    if (finish - start >= MIN_LAYER_SECONDS) return { start, end: finish }
    if (start + MIN_LAYER_SECONDS <= room.to) return { start, end: start + MIN_LAYER_SECONDS }
    return { start: finish - MIN_LAYER_SECONDS, end: finish }
}

/** Первое свободное место дорожки, `null` — его нет. */
export function firstSpot(
    layers: readonly Layer[],
    track: number,
    limits: TimeLimits,
    spans: Spans = [],
): number | null {
    const up = (time: number) => Math.ceil(time / PLACE_STEP) * PLACE_STEP
    const candidates = [
        ...[limits.from, ...on(layers, track).map(end)].map(up),
        ...spans.map(({ from }) => from).filter((from) => from >= limits.from),
    ].sort((a, b) => a - b)

    for (const start of candidates) {
        const room = roomAt(layers, track, start, limits, spans)
        if (room && room.to - start >= MIN_LAYER_SECONDS) return start
    }
    return null
}

/** Отрезок нового слоя: длина из выбранного места, но не дальше соседа. */
export function placeSpan(
    layers: readonly Layer[],
    { track, start, end: until }: LayerPlace,
    limits: TimeLimits,
    spans: Spans = [],
) {
    const room = roomAt(layers, track, start, limits, spans)
    const finish = Math.min(until ?? start + NEW_LAYER_SECONDS, room?.to ?? start)

    return room && finish - start >= MIN_LAYER_SECONDS ? { start, duration: finish - start } : null
}

export interface Borders {
    spans?: Spans
    /** Ближе стольких секунд элемент прилипает к другим элементам и границам роликов. */
    tolerance?: number
}

/** Слой, у которого край `edge` поставили на `wanted`, в границах ролика. У идущего слоя меняется только конец. */
export function resizeLayer(
    own: Layer,
    edge: 'start' | 'end',
    wanted: number,
    layers: readonly Layer[],
    limits: TimeLimits,
    { spans = [], tolerance = 0 }: Borders = {},
): Layer {
    const layer = cropToSpan(own, spans)
    const span = spanOf(layer, spans)
    const rest = layers.filter(({ id }) => id !== layer.id)
    const row = on(rest, layer.track)
    const finish = end(layer)
    const place = (from: number, to: number) =>
        snapInside(wanted, { from, to }, snapTargets(rest, spans), tolerance) ?? clamp(Math.round(wanted), from, to)

    if (edge === 'start') {
        if (layer.start < limits.from) return layer
        const from = Math.max(limits.from, span.from, ...row.filter((item) => end(item) <= layer.start).map(end))
        // Элемент короче пяти секунд укоротить уже нельзя, продлить можно.
        const start = Math.ceil(place(from, Math.max(layer.start, finish - MIN_LAYER_SECONDS)))

        return { ...layer, start, duration: finish - start }
    }
    if (finish <= limits.from) return layer
    const to = Math.min(limits.to, span.to, ...row.filter(({ start }) => start >= finish).map(({ start }) => start))
    const from = Math.ceil(Math.max(layer.start, limits.from)) + MIN_LAYER_SECONDS

    // Идущему слою могло остаться меньше пяти секунд: укоротить его уже нельзя, продлить можно.
    return { ...layer, duration: place(Math.min(from, finish), to) - layer.start }
}

export interface LayerMove {
    /** На сколько секунд. */
    shift: number
    /** На сколько дорожек вверх, вниз с минусом. */
    rows: number
}

/**
 * Слои после правки: от `changed` берутся место, длина и дорожка, остальное могли изменить в другом окне. Тех, что там
 * удалили, правка не возвращает: новые только `added`.
 */
export function withChanges(
    layers: readonly Layer[],
    changed: readonly Layer[],
    added: readonly Layer[] = [],
): Layer[] {
    const next = new Map(changed.map((layer) => [layer.id, layer]))
    const moved = (layer: Layer): Layer => {
        const { start, duration, track, name } = next.get(layer.id) ?? layer

        return { ...layer, start, duration, track, name: track === layer.track ? layer.name : name }
    }

    return [...layers.map((layer) => (next.has(layer.id) ? moved(layer) : layer)), ...added]
}

/** Слои группы на новых местах. `null` — место занято, за пределами или через границу ролика. */
export function shiftLayers(
    group: readonly Layer[],
    { shift, rows }: LayerMove,
    layers: readonly Layer[],
    tracks: readonly Track[],
    limits: TimeLimits,
    spans: Spans = [],
): Layer[] | null {
    const moving = new Set(group.map(({ id }) => id))
    const rest = layers.filter(({ id }) => !moving.has(id))
    const crosses = (layer: Layer) => {
        const { from, to } = spanAt(spans, layer.start)

        return layer.start < from || end(layer) > to
    }
    const result: Layer[] = []

    for (const layer of group) {
        const track = tracks[tracks.findIndex(({ id }) => id === layer.track) - rows]
        const moved = { ...layer, start: layer.start + shift, track: track?.id ?? 0, name: track?.name ?? '' }

        if (!track || moved.start < limits.from || end(moved) > limits.to || crosses(moved)) return null
        if (on(rest, moved.track).some((item) => item.start < end(moved) && end(item) > moved.start)) return null
        result.push(moved)
    }
    return result
}

/** Ролики вокруг этого времени: место рядом ищем только в них. */
function spansNear(spans: Spans, time: number) {
    const index = spans.findIndex(({ to }) => to > time)

    return spans.slice(Math.max(0, index - NEAR_SPANS), index + NEAR_SPANS + 1)
}

/**
 * Место копии: сразу следом на том же слое, ролик кончился — в начале следующего, а если занято — ближайшее свободное
 * дальше. Копия длиннее ролика обрезается по нему. `null` — места нет.
 */
export function copySpot(
    layer: Layer,
    layers: readonly Layer[],
    limits: TimeLimits,
    spans: Spans = [],
): Pick<Layer, 'start' | 'duration'> | null {
    const first = Math.ceil(Math.max(end(layer), limits.from))
    const starts = [first, ...on(layers, layer.track).map(end), ...spans.map(({ from }) => from)]

    for (const start of starts.filter((time) => time >= first).sort((a, b) => a - b)) {
        const span = spanAt(spans, start)
        const duration = Math.min(layer.duration, span.to - span.from)
        const room = roomAt(layers, layer.track, start, limits, spans)

        if (room && duration >= Math.min(layer.duration, MIN_LAYER_SECONDS) && room.to - start >= duration)
            return { start, duration }
    }
    return null
}

/**
 * То же, но на ближайшее свободное место. Расстояние между слоями сохраняется. Если на той дорожке места нет, слои
 * остаются на своих дорожках. `null` — места нет нигде.
 */
export function moveLayers(
    whole: readonly Layer[],
    { shift, rows }: LayerMove,
    layers: readonly Layer[],
    tracks: readonly Track[],
    limits: TimeLimits,
    { spans = [], tolerance = 0 }: Borders = {},
): Layer[] | null {
    if (!whole.length) return null
    const group = whole.map((layer) => cropToSpan(layer, spans))
    const indexes = group.map((layer) => tracks.findIndex(({ id }) => id === layer.track))
    const allowed = clamp(rows, Math.max(...indexes) - tracks.length + 1, Math.min(...indexes))
    const moving = new Set(group.map(({ id }) => id))
    const rest = layers.filter(({ id }) => !moving.has(id))
    const first = Math.ceil(limits.from) - Math.min(...group.map(({ start }) => start))
    const last = limits.to - Math.max(...group.map(end))
    const pulled = clamp(shift, first, last)
    const wanted = clamp(Math.round(shift), first, last)
    const sticky = snapsOf(
        group.flatMap((layer) => [layer.start + pulled, end(layer) + pulled]),
        snapTargets(rest, spans),
        tolerance,
    ).map((snap) => Math.round(pulled + snap.shift))
    const borders = group.flatMap((layer) =>
        spansNear(spans, layer.start + wanted).flatMap(({ from, to }) => [from - layer.start, to - end(layer)]),
    )
    const byDistance = (a: number, b: number) => Math.abs(a - wanted) - Math.abs(b - wanted)
    const nearest = (height: number) => {
        const rowOf = (layer: Layer) => tracks[tracks.findIndex(({ id }) => id === layer.track) - height]?.id
        const edges = group.flatMap((layer) =>
            rest
                .filter(({ track }) => track === rowOf(layer))
                .flatMap((item) => [end(item) - layer.start, item.start - end(layer)]),
        )

        for (const next of [...sticky, ...[wanted, ...edges, ...borders].sort(byDistance)]) {
            const moved = shiftLayers(group, { shift: next, rows: height }, layers, tracks, limits, spans)
            if (moved) return moved
        }
        return null
    }

    return nearest(allowed) ?? (allowed ? nearest(0) : null)
}

/** Больше всего элементов одновременно, пока идёт хотя бы один из `ids`. Заглушки в эфир не выходят. */
function busiest(layers: readonly Layer[], ids: ReadonlySet<number>): number {
    const live = layers.filter(({ missing }) => !missing)
    const own = live.filter(({ id }) => ids.has(id))
    const times = live.map(({ start }) => start).filter((time) => own.some((layer) => isShown(layer, time)))

    return Math.max(0, ...times.map((time) => live.filter((layer) => isShown(layer, time)).length))
}

/** Элементам `ids` не хватает места в эфире. Если раньше было не свободнее, правка ничего не портит. */
export function isCrowded(next: readonly Layer[], before: readonly Layer[], ids: ReadonlySet<number>): boolean {
    const peak = busiest(next, ids)

    return peak > MAX_SHOWN && peak > busiest(before, ids)
}

// Вид

export const LAYER_COLORS = [
    { value: '#0b57c2', name: 'Синий' },
    { value: '#b3202c', name: 'Красный' },
    { value: '#111111', name: 'Чёрный' },
    { value: '#ffffff', name: 'Белый' },
    { value: '#f5c518', name: 'Жёлтый' },
] as const

const BLUE = LAYER_COLORS[0].value
const RED = LAYER_COLORS[1].value
const LIGHT: readonly string[] = [LAYER_COLORS[3].value, LAYER_COLORS[4].value]

/** На белой и жёлтой плашке буквы чёрные. */
export const inkOn = (color: string | null) => (LIGHT.includes(color ?? '') ? '#111111' : '#ffffff')

export const SHAPES: { kind: ShapeKind; name: string; icon: IconName }[] = [
    { kind: 'rect', name: 'Прямоугольник', icon: 'rect' },
    { kind: 'circle', name: 'Круг', icon: 'circle' },
    { kind: 'line', name: 'Линия', icon: 'line' },
]

export const PLATES: { kind: PlateKind; name: string; icon: IconName }[] = [
    { kind: 'rect', name: 'Прямоугольник', icon: 'rect' },
    { kind: 'circle', name: 'Круг', icon: 'circle' },
    { kind: 'none', name: 'Без фигуры', icon: 'text' },
]

export const plateOf = ({ plate }: LayerLook): PlateKind => plate ?? 'rect'

const SHAPE_SIZE: Record<ShapeKind, { w: number; h: number }> = {
    rect: { w: 30, h: 28 },
    circle: { w: 18, h: 32 },
    line: { w: 36, h: 1.5 },
}
const NEW_LINE: LayerLine = { x1: 25, y1: 65, x2: 60, y2: 65, width: 1.4, start: 'none', end: 'none' }
const EMPTY: LayerLook = {
    kind: 'text',
    x: 6,
    y: 70,
    w: 40,
    h: 0,
    color: null,
    text: null,
    shape: null,
    line: null,
    picture: null,
}

export const textLook = (): LayerLook => ({ ...EMPTY, color: BLUE, text: 'Скоро начнём' })
export const shapeLook = (shape: ShapeKind): LayerLook =>
    withShape({ ...EMPTY, kind: 'shape', color: RED, x: 35, y: 35 }, shape)
export const pictureLook = (picture: NonNullable<LayerLook['picture']>): LayerLook => ({
    ...EMPTY,
    kind: 'graphic',
    x: 64,
    y: 8,
    w: 30,
    picture,
})

export function withShape(look: LayerLook, shape: ShapeKind): LayerLook {
    return { ...look, ...SHAPE_SIZE[shape], shape, line: shape === 'line' ? (look.line ?? NEW_LINE) : look.line }
}

/** Слой другого типа на том же месте кадра. У графики картинка уже должна быть выбрана. */
export function withKind(look: LayerLook, kind: LayerKind): LayerLook {
    const base = {
        ...look,
        kind,
        x: Math.min(look.x, 60),
        y: Math.min(look.y, 65),
        color: look.color ?? (kind === 'shape' ? RED : BLUE),
    }

    if (kind === 'text') return { ...base, w: 40, text: look.text ?? 'Текст' }
    if (kind === 'graphic') return { ...base, w: 30 }
    return withShape(base, look.shape ?? 'rect')
}

/** Другая картинка: графика остаётся на своём месте, текст и фигура становятся графикой. */
export function replacePicture(look: LayerLook, picture: NonNullable<LayerLook['picture']>): LayerLook {
    const next = { ...look, picture }

    return look.kind === 'graphic' && look.picture ? next : withKind(next, 'graphic')
}

/** Как слой назван на дорожке и в вопросе. */
export function layerTitle({ kind, text, shape, picture }: LayerLook) {
    if (kind === 'text') return text?.trim() || 'Текст'
    if (kind === 'graphic') return picture?.name ?? 'Графика'
    return SHAPES.find((item) => item.kind === shape)?.name ?? 'Фигура'
}

/** «1 элемент», «2 элемента», «5 элементов». */
export function layerCount(count: number) {
    const form = new Intl.PluralRules('ru').select(count)

    return `${count} ${form === 'one' ? 'элемент' : form === 'few' ? 'элемента' : 'элементов'}`
}
