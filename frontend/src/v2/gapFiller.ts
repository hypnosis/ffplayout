import type { ClipSource, GapFiller, ProgramItem } from './types.ts'

/**
 * Своя заставка в промежутке. На сервер она уходит цепочкой элементов с этим названием, каждый не длиннее файла. Одним
 * элементом нельзя: если эфир вернётся в его середину (перезапуск, конец прямого эфира), сервер станет искать место за
 * концом файла и до следующего ролика покажет чёрный экран. Цепочку он ещё и перечитывает на каждом повторе, как общую
 * заставку, поэтому правки идущего промежутка доходят до эфира.
 */
export const FILLER_NAME = 'Заставка'
/**
 * Папка для картинок «Начало в…». У каждого канала своя: хранилище бывает общим, а лишние картинки пульт удаляет. Имя с
 * точкой сервер прячет из списков.
 */
export const cardFolder = (channel: number) => `.pult/${channel}`
/** Более короткий ролик дал бы тысячи элементов на день. */
export const MIN_FILLER_SECONDS = 5

/**
 * Сколько повторов помещается в день. Сервер пишет тысячу элементов около 0,7 с, а запрос больше 2 МБ не принимает
 * совсем. Ролика на 29 секунд хватает на сутки.
 */
export const MAX_REPEATS = 3000

/** У картинки своей длины нет, столько она стоит за один повтор. */
const IMAGE_SECONDS = 30
/** Короткий хвост сервер пропускает, поэтому делим его с предыдущим повтором. */
const MIN_PIECE_SECONDS = 3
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

export const cardName = (time: string) => `Начало в ${time}`

/** `look` отличает картинки, нарисованные поверх разных общих заставок. */
export function cardPath(channel: number, time: string, look: string) {
    let hash = 5381

    for (const char of look) hash = (hash * 33 + char.codePointAt(0)!) >>> 0
    return `${cardFolder(channel)}/start-${time.replace(':', '')}-${hash.toString(36)}.jpg`
}

export function isFillerItem(item: ProgramItem) {
    return item.source !== '' && item.title === FILLER_NAME
}

export function createFiller({ source, name, duration }: ClipSource, gap: Gap): GapFiller {
    return { ...gap, source, name, loop: isImage(source) ? IMAGE_SECONDS : duration, raw: {} }
}

/** Заставка из первого элемента цепочки. */
export function itemToFiller(item: ProgramItem, source: string, name: string, gap: Gap): GapFiller {
    return { ...createFiller({ source, name, duration: item.duration, kind: 'clip' }, gap), raw: item }
}

export function fillerItems({ start, end, source, loop, raw }: GapFiller): ProgramItem[] {
    const items: ProgramItem[] = []
    let left = roundMs(end - start)

    while (left > EPSILON) {
        const tail = left - loop
        const out = roundMs(tail <= EPSILON ? left : tail < MIN_PIECE_SECONDS ? left / 2 : loop)

        items.push({
            ...raw,
            source: raw.source ?? source,
            title: FILLER_NAME,
            in: 0,
            out,
            duration: isImage(source) ? out : loop,
        })
        left = roundMs(left - out)
    }
    return items
}

const repeats = ({ start, end, loop }: GapFiller) => Math.ceil((end - start) / loop)

/** Самый короткий ролик, который можно повторять в этом промежутке, если в дне уже есть `others`. */
export function shortestLoop({ start, end }: Gap, others: readonly GapFiller[]) {
    const left = MAX_REPEATS - others.reduce((sum, filler) => sum + repeats(filler), 0)

    return Math.max(MIN_FILLER_SECONDS, left > 0 ? Math.ceil((end - start) / left) : Infinity)
}

/** Отделяет заставки, повторы которых не помещаются в день. Первыми уходят самые частые. */
export function splitByRepeats(fillers: readonly GapFiller[]): { kept: GapFiller[]; extra: GapFiller[] } {
    const kept = [...fillers].sort((a, b) => repeats(a) - repeats(b))
    const extra: GapFiller[] = []

    while (kept.reduce((sum, filler) => sum + repeats(filler), 0) > MAX_REPEATS) extra.push(kept.pop()!)
    return { kept: kept.sort((a, b) => a.start - b.start), extra }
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
