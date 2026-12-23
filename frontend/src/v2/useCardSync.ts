import { onBeforeUnmount, watch } from 'vue'

import { cardName, cardTime } from './gapFiller'
import { useBroadcast } from './stores/broadcast'
import { useSchedule } from './stores/schedule'
import { useStartCards } from './stores/startCards'
import { usePultUi } from './stores/ui'
import type { GapFiller } from './types'

/** Ролик могут двигать несколько раз подряд: рисуем, когда он встал. */
const SETTLE_MS = 1500
const RETRY_MS = 30_000
const TIDY_MS = 20_000
const TIDY_AGAIN_MS = 6 * 60_000

interface Stale {
    date: string
    filler: GapFiller
    /** Какое время должно быть на картинке. */
    time: string
}

/** Держит «Начало в…» в согласии с временем следующего ролика. Работает, пока открыт таймлайн. */
export function useCardSync() {
    const broadcast = useBroadcast()
    const schedule = useSchedule()
    const cards = useStartCards()
    const ui = usePultUi()
    let timer: ReturnType<typeof setTimeout> | undefined
    let tidyTimer: ReturnType<typeof setTimeout> | undefined
    let running = false
    let stopped = false
    /** О какой картинке уже сказали, что она не обновилась. */
    let reported = ''

    function stale(): Stale[] {
        const { today, position } = broadcast
        if (!today || position === null || !broadcast.online || !schedule.canWrite) return []

        return Object.values(schedule.days).flatMap(({ date, fillers }) =>
            fillers.flatMap((filler) => {
                const shown = cardTime(filler.source)
                const time = schedule.timeText(filler.end)
                const over = date < today || (date === today && filler.end <= position)

                return shown && shown !== time && !over ? [{ date, filler, time }] : []
            }),
        )
    }

    async function sync() {
        if (running) return
        running = true
        let failed = false

        for (const { date, filler, time } of stale()) {
            try {
                const card = await cards.prepare(time)

                if (stopped) break
                // Пока рисовали, ролик могли сдвинуть ещё раз: эту картинку сменит следующий круг.
                schedule.replaceCard(date, filler, card)
            } catch (error) {
                failed = true
                const key = `${date} ${filler.start} ${time}`

                if (reported !== key)
                    ui.fail(`На заставке осталось «${filler.name}», а нужно «${cardName(time)}»`, error)
                reported = key
            }
        }
        running = false
        if (stopped) return
        if (stale().length) plan(failed ? RETRY_MS : SETTLE_MS)
    }

    function plan(delay: number) {
        clearTimeout(timer)
        timer = setTimeout(() => void sync(), delay)
    }

    function planTidy(delay: number) {
        clearTimeout(tidyTimer)
        tidyTimer = setTimeout(async () => {
            if ((await cards.tidy()) && !stopped) planTidy(TIDY_AGAIN_MS)
        }, delay)
    }

    /** Отмена могла вернуть картинку, которую уже убрали с сервера из другой вкладки. */
    async function restore(sources: string[]) {
        for (const source of sources) {
            try {
                await cards.ensure(source)
            } catch (error) {
                ui.fail(`Картинки «${cardName(cardTime(source))}» нет на сервере`, error)
            }
        }
    }

    watch(
        () =>
            stale()
                .map(({ date, filler, time }) => `${date} ${filler.start} ${time}`)
                .join(),
        (list) => (list ? plan(SETTLE_MS) : clearTimeout(timer)),
        { immediate: true },
    )
    watch(
        () => [
            ...new Set(
                Object.values(schedule.days).flatMap(({ fillers }) =>
                    fillers.map(({ source }) => source).filter(cardTime),
                ),
            ),
        ],
        (now, before = []) => {
            const added = now.filter((source) => !before.includes(source))

            if (added.length && broadcast.online && schedule.canWrite) void restore(added)
            if (now.join() !== before.join()) planTidy(TIDY_MS)
        },
    )
    // Лишние картинки могли остаться с прошлого раза.
    planTidy(TIDY_MS)
    onBeforeUnmount(() => {
        stopped = true
        clearTimeout(timer)
        clearTimeout(tidyTimer)
    })
}
