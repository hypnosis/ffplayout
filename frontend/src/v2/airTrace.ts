import { isFillerItem } from './gapFiller.ts'
import type { BroadcastStatus } from './types.ts'

/** Сдвиг расписания больше стольких секунд — эфир переключили. */
const SHIFT_JUMP = 1

/** С какого момента в эфире то, что идёт сейчас. Сервер этого не сообщает, момент смены замечает пульт. */
export interface AirTrace {
    /** Что в эфире. */
    key: string
    shift: number
    /** Время сервера в миллисекундах. `null` — смену не видели. */
    since: number | null
}

/**
 * Прежний след, если в эфире то же самое, иначе новый. `watched` — пульт следил за эфиром без перерыва: только тогда он
 * знает, когда случилась смена. Общая заставка — одно и то же, сколько бы файлов папки ни чередовалось.
 */
export function traceAir(
    last: AirTrace | null,
    status: BroadcastStatus,
    { time, watched }: { time: number; watched: boolean },
): AirTrace | null {
    let key = ''
    let shift = 0

    if (status.running) {
        const { source } = status.media
        // Между показами заставки сервер на миг остаётся без файла.
        if (!source && !status.ingest) return last
        if (status.ingest) key = 'live'
        else if (isFillerItem(status.media)) key = `own:${source}`
        else key = status.media.is_placeholder ? 'filler' : source
        shift = status.shift
    }
    if (last?.key === key && Math.abs(last.shift - shift) <= SHIFT_JUMP) return last
    return { key, shift, since: watched && last ? time : null }
}
