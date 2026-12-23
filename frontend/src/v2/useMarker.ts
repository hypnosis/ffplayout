import { computed, onBeforeUnmount, ref, type Ref } from 'vue'

import { useBroadcast } from './stores/broadcast'
import { useSchedule } from './stores/schedule'
import { markerTime, type RibbonPoint, shiftPoint } from './timeline'
import type { useRibbon } from './useRibbon'

/** Сдвиг в пикселях, после которого нажатие становится перетаскиванием. */
const THRESHOLD = 4

/** Жёлтый маркер: куда «+» поставит ролик. Эфир он не двигает. */
export function useMarker(view: ReturnType<typeof useRibbon>, scroller: Ref<HTMLElement | null>) {
    const broadcast = useBroadcast()
    const schedule = useSchedule()
    /** Где мышь в окне, пока она над таймлайном. */
    const pointer = ref<number | null>(null)
    const held = ref(false)
    const dragging = ref(false)
    let listeners: AbortController | undefined

    function pointAt(clientX: number): RibbonPoint {
        const { date, seconds } = view.pointAt(clientX)
        const { dayLength } = broadcast

        return { date, seconds: markerTime(seconds, schedule.clipsOf(date), view.pixels.value, dayLength) }
    }

    const hover = computed(() =>
        pointer.value === null || held.value || !view.ribbon.value.count ? null : pointAt(pointer.value),
    )

    function set(clientX: number) {
        schedule.marker = pointAt(clientX)
    }

    /** Полоса прокрутки тоже принадлежит таймлайну, но нажимают на неё не ради маркера. */
    function onScrollbar({ clientX, clientY }: MouseEvent) {
        const { clientWidth, clientHeight } = scroller.value!
        const { left, top } = scroller.value!.getBoundingClientRect()

        return clientY >= top + clientHeight || clientX >= left + clientWidth
    }

    function follow(event: PointerEvent) {
        const free = event.pointerType !== 'touch' && !event.buttons && !onScrollbar(event)

        pointer.value =
            free && !(event.target as HTMLElement).closest('.mk, button, .rows, .corner') ? event.clientX : null
    }

    function finish() {
        listeners?.abort()
        listeners = undefined
        view.stopEdgeScroll()
        held.value = dragging.value = false
    }

    /** Берёт маркер. Если нажали мимо него, сначала ставит под указатель. */
    function grab(event: PointerEvent, onHandle: boolean) {
        finish()
        const { clientX, pointerId } = event
        const before = schedule.marker
        let lastX = clientX

        if (!onHandle) set(clientX)
        // Взяли не за середину — маркер не прыгает под указатель.
        const offset = onHandle && before ? clientX - (view.viewLeft() + view.xOf(before) - view.scrollLeft.value) : 0
        const update = () => set(lastX - offset)

        held.value = true
        listeners = new AbortController()
        const { signal } = listeners
        const ours = (handler: (move: PointerEvent) => void) => (move: PointerEvent) => {
            if (move.pointerId === pointerId) handler(move)
        }
        const cancel = () => {
            schedule.marker = before
            finish()
        }

        window.addEventListener(
            'pointermove',
            ours((move) => {
                if (!dragging.value && Math.abs(move.clientX - clientX) < THRESHOLD) return
                dragging.value = true
                lastX = move.clientX
                update()
                view.edgeScroll(lastX, update)
            }),
            { signal },
        )
        window.addEventListener('pointerup', ours(finish), { signal })
        window.addEventListener('pointercancel', ours(cancel), { signal })
        window.addEventListener('keydown', (key) => key.key === 'Escape' && cancel(), { signal })
    }

    function step(seconds: number) {
        if (!schedule.marker) return
        const next = shiftPoint(schedule.marker, seconds, broadcast.dayLength)
        if (next.date > schedule.lastDate) return

        schedule.marker = next
        if (!view.isVisible(next)) void view.show(next)
    }

    onBeforeUnmount(finish)
    return { hover, held, dragging, set, grab, step, follow, onScrollbar, leave: () => (pointer.value = null) }
}
