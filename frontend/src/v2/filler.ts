import { isInside, relativeSource } from './schedule.ts'
import type { BroadcastStatus } from './types.ts'

/** Файл `source` — это заставка `filler` или лежит в ней: заставкой бывает и папка. */
export function isFrom(source: string, filler: string) {
    return filler !== '' && isInside(source, filler)
}

/**
 * Общая заставка, которую сервер играет прямо сейчас, или пустая строка. Своя помечена не им, а `role` записи, поэтому
 * сюда не попадает.
 */
export function fillerOnAir(status: BroadcastStatus, root: string) {
    if (!status.running || status.ingest || !status.media.is_placeholder) return ''

    return relativeSource(status.media.source, root)
}
