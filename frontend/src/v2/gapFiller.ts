import type { ClipSource, GapFiller, ProgramItem } from './types.ts'

/**
 * Своя заставка в промежутке. На сервер она уходит одним элементом с `role: 'filler'`: `in` и `out` задают весь
 * промежуток, а короткий файл сервер повторяет сам.
 */
export const FILLER_NAME = 'Заставка'
const COMMON_FILLER_NAME = 'Общая заставка'
/**
 * Папка для картинок «Начало в…». У каждого канала своя: хранилище бывает общим, а лишние картинки пульт удаляет. Имя с
 * точкой сервер прячет из списков.
 */
export const cardFolder = (channel: number) => `.pult/${channel}`
const EPSILON = 0.001
/** Форматы, которые понимают и сервер, и браузер. */
const IMAGE = /\.(jpe?g|png|webp|gif|bmp|avif)$/i
/** Раньше картинки всех каналов лежали прямо в `.pult`: в расписании такие ещё стоят. */
const CARD = /^\.pult\/(?:\d+\/)?start-(\d\d)(\d\d)-[^/]+\.jpg$/

const roundMs = (seconds: number) => Math.round(seconds * 1000) / 1000

export interface Gap {
    start: number
    end: number
}

export const isImage = (source: string) => IMAGE.test(source)

/** «22:00» для картинки «Начало в 22:00», для остальных файлов — пустая строка. */
export function cardTime(source: string) {
    const [, hours, minutes] = CARD.exec(source) ?? []

    return hours ? `${hours}:${minutes}` : ''
}

/** Заставка в эфире своя, а не общая: общую сервер помечает заменой. */
export const isOwnFiller = (media: ProgramItem & { is_placeholder?: boolean }) =>
    isFillerItem(media) && !media.is_placeholder

export const cardName = (time: string) => `Начало в ${time}`

/** `look` отличает картинки, нарисованные поверх разных общих заставок. */
export function cardPath(channel: number, time: string, look: string) {
    let hash = 5381

    for (const char of look) hash = (hash * 33 + char.codePointAt(0)!) >>> 0
    return `${cardFolder(channel)}/start-${time.replace(':', '')}-${hash.toString(36)}.jpg`
}

/** Записи без `role` сделаны раньше: их узнаём по названию. */
export function isFillerItem({ role, title }: ProgramItem) {
    return role ? role === 'filler' : title === FILLER_NAME
}

/** Промежуток с общей заставкой. Файл не указан: сервер берёт его из настроек, когда играет. */
export const commonFillerItem = (length: number): ProgramItem => ({
    source: '',
    title: COMMON_FILLER_NAME,
    role: 'filler',
    in: 0,
    out: length,
    duration: length,
})

export function createFiller({ source, name, duration }: ClipSource, gap: Gap): GapFiller {
    return { ...gap, source, name, loop: isImage(source) ? 0 : duration, raw: {} }
}

/** Заставка из первого элемента цепочки. */
export function itemToFiller(item: ProgramItem, source: string, name: string, gap: Gap): GapFiller {
    return { ...createFiller({ source, name, duration: item.duration, kind: 'clip' }, gap), raw: item }
}

export function fillerItem({ start, end, source, loop, raw }: GapFiller): ProgramItem {
    const out = roundMs(end - start)

    return {
        ...raw,
        source: raw.source ?? source,
        title: FILLER_NAME,
        role: 'filler',
        in: 0,
        out,
        duration: isImage(source) ? out : loop,
    }
}

/**
 * Свои заставки после правки роликов. Заставка держится за край своего промежутка: сначала за начало, потом за конец.
 * Поэтому она тянется вместе с ним, остаётся перед роликом, который его разделил, и пропадает вместе с промежутком.
 */
export function followGaps(fillers: readonly GapFiller[], gaps: readonly Gap[]): GapFiller[] {
    const left = [...fillers]
    const same = (a: number, b: number) => Math.abs(a - b) <= EPSILON
    const take = (matches: (filler: GapFiller) => boolean) => {
        const index = left.findIndex(matches)

        return index < 0 ? undefined : left.splice(index, 1)[0]
    }
    const kept = gaps.map((gap) => take((filler) => same(filler.start, gap.start)))

    gaps.forEach((gap, index) => (kept[index] ??= take((filler) => same(filler.end, gap.end))))
    return gaps.flatMap(({ start, end }, index) => {
        const filler = kept[index]
        return filler ? [{ ...filler, start, end }] : []
    })
}
