import { useEventListener } from '@vueuse/core'
import { onBeforeUnmount, type Ref } from 'vue'

import { wheelZoom } from './timeline'
import type { useTimelineView } from './useTimelineView'

/** После такой паузы место под пальцами берём заново: лента могла сдвинуться. */
const PAUSE_MS = 100

/** Safari сообщает о сведении пальцев на тачпаде своими событиями. `scale` — во сколько раз с начала жеста. */
type GestureEvent = UIEvent & { scale: number; clientX: number }

/**
 * Сведение и разведение пальцев над таймлайном: тачпад, колесо с Ctrl и сенсорный экран. Место под указателем стоит,
 * страница не увеличивается. `begin` — можно ли сейчас менять масштаб, `touch` — пальцами по экрану.
 */
export function usePinch(
    target: Ref<HTMLElement | null>,
    view: Pick<ReturnType<typeof useTimelineView>, 'scale' | 'timeAt' | 'viewLeft' | 'zoom'>,
    begin: (touch: boolean) => boolean,
) {
    /** Что под пальцами: место на экране и время на ленте. */
    let held: { clientX: number; time: number } | null = null
    let lastAt = 0
    /** Во сколько раз изменить масштаб в ближайшем кадре. */
    let factor = 1
    let frame = 0
    /** Размах пальцев Safari в прошлом событии. */
    let gesture = 1
    /** Расстояние между пальцами на экране. `null` — жеста нет. */
    let spread: number | null = null

    function apply(clientX: number) {
        frame = 0
        const now = performance.now()

        if (held?.clientX !== clientX || now - lastAt > PAUSE_MS) held = { clientX, time: view.timeAt(clientX) }
        lastAt = now
        const next = view.scale.value * factor

        factor = 1
        void view.zoom(next, held.time, clientX - view.viewLeft())
    }

    /** Событий за кадр бывает несколько, а масштаб меняем один раз. */
    function pinch(by: number, clientX: number) {
        factor *= by
        cancelAnimationFrame(frame)
        frame = requestAnimationFrame(() => apply(clientX))
    }

    const options = { passive: false }

    useEventListener(
        target,
        'wheel',
        (event: WheelEvent) => {
            if (!event.ctrlKey) return
            event.preventDefault()
            if (begin(false)) pinch(wheelZoom(event), event.clientX)
        },
        options,
    )
    useEventListener(
        target,
        ['gesturestart', 'gesturechange', 'gestureend'],
        (event: Event) => {
            const { scale, clientX } = event as GestureEvent

            event.preventDefault()
            // На iPhone те же пальцы приходят и касаниями.
            if (spread !== null) return
            if (event.type === 'gesturechange' && begin(false)) pinch(scale / gesture, clientX)
            gesture = event.type === 'gesturechange' ? scale : 1
        },
        options,
    )

    /** Пальцы, которые легли на таймлайн. Остальные держат что-то ещё. */
    const own = new Set<number>()
    const fingers = ({ touches }: TouchEvent) => [...touches].filter(({ identifier }) => own.has(identifier))
    const between = ([one, other]: Touch[]) => ({
        size: Math.max(1, Math.hypot(one!.clientX - other!.clientX, one!.clientY - other!.clientY)),
        middle: (one!.clientX + other!.clientX) / 2,
    })

    useEventListener(
        target,
        'touchstart',
        (event: TouchEvent) => {
            for (const { identifier } of event.changedTouches) own.add(identifier)
            const touches = fingers(event)

            spread = touches.length === 2 && begin(true) ? between(touches).size : null
            if (spread !== null && event.cancelable) event.preventDefault()
        },
        options,
    )
    useEventListener(
        target,
        'touchmove',
        (event: TouchEvent) => {
            const touches = fingers(event)
            if (spread === null || touches.length !== 2) return
            const { size, middle } = between(touches)

            if (event.cancelable) event.preventDefault()
            pinch(size / spread, middle)
            spread = size
        },
        options,
    )
    // Элемент под пальцем могли перерисовать, поэтому конец касания ловим на всём окне.
    useEventListener(window, ['touchend', 'touchcancel'], (event: TouchEvent) => {
        for (const { identifier } of event.changedTouches) if (own.delete(identifier)) spread = null
    })
    onBeforeUnmount(() => cancelAnimationFrame(frame))
}
