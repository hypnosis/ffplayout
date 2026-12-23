import { isFillerItem } from './gapFiller.ts'
import { isInside, isLive, relativeSource } from './schedule.ts'
import type { BroadcastStatus, Clip } from './types.ts'

/** Файл `source` — это заставка `filler` или лежит в ней: заставкой бывает и папка. */
export function isFrom(source: string, filler: string) {
    return filler !== '' && isInside(source, filler)
}

/**
 * Общая заставка, которую сервер играет прямо сейчас, или пустая строка. Сервер её не помечает: это файл, которого нет
 * в расписании дня и который не мог остаться со вчера.
 */
export function fillerOnAir(status: BroadcastStatus, clips: readonly Clip[], position: number, root: string) {
    if (!status.running || status.ingest || status.mode !== 'playlist') return ''
    const source = relativeSource(status.media.source, root)

    if (!source || isLive(source) || isFillerItem(status.media) || position <= status.media.out - status.media.in)
        return ''
    return clips.some((clip) => clip.source === source) ? '' : source
}
