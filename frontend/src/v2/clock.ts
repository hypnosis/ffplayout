import type { ClockSample } from './types.ts'

/**
 * Часы сервера. Заголовок Date округлён до секунды, поэтому каждый ответ даёт только границы разницы с часами
 * браузера. Несколько ответов сужают их до долей секунды.
 */
export function createServerClock() {
    let low = -Infinity
    let high = Infinity

    return {
        observe({ dateMs, sentAt, receivedAt }: ClockSample) {
            const from = dateMs - receivedAt
            const to = dateMs + 1000 - sentAt

            low = Math.max(low, from)
            high = Math.min(high, to)
            // Часы сервера или браузера перевели: старые границы больше не верны.
            if (low > high) {
                low = from
                high = to
            }
        },
        /** Сколько миллисекунд прибавить к часам браузера, `null` — сервер ещё не отвечал. */
        offset() {
            return Number.isFinite(low) ? (low + high) / 2 : null
        },
        reset() {
            low = -Infinity
            high = Infinity
        },
    }
}
