import { useElementSize, useEventListener } from '@vueuse/core'
import { computed, nextTick, onBeforeUnmount, ref, type Ref } from 'vue'

import { clampScale, DEFAULT_SCALE } from './timeline'

/** Запас по краям в пикселях, чтобы при прокрутке не мелькала пустота. */
const OVERSCAN = 400
/** Место эфира ставим не к самому краю, а немного правее. */
const LEFT_SHARE = 0.14
const LEFT_MAX = 130
const EDGE = 44
/** Чем ближе указатель к краю, тем быстрее, но не больше стольких пикселей за шаг. */
const EDGE_STEP = 12
const EDGE_MS = 16

/** Масштаб и прокрутка таймлайна. Время в секундах от начала дня. */
export function useTimelineView(scroller: Ref<HTMLElement | null>) {
    const scale = ref(DEFAULT_SCALE)
    const scrollLeft = ref(0)
    const { width } = useElementSize(scroller)
    /** Пикселей в секунде. */
    const pixels = computed(() => scale.value / 3600)
    const range = computed(() => ({
        from: Math.max(0, (scrollLeft.value - OVERSCAN) / pixels.value),
        to: (scrollLeft.value + width.value + OVERSCAN) / pixels.value,
    }))
    let edgeTimer: ReturnType<typeof setInterval> | undefined
    let edgeStep = 0

    function scrollTo(left: number) {
        const element = scroller.value
        if (!element) return
        element.scrollLeft = left
        scrollLeft.value = element.scrollLeft
    }

    function isVisible(time: number) {
        const x = time * pixels.value - scrollLeft.value

        return x >= 0 && x <= width.value
    }

    function show(time: number) {
        scrollTo(time * pixels.value - Math.min(width.value * LEFT_SHARE, LEFT_MAX))
    }

    /** Меняет масштаб так, чтобы `anchor` остался на своём месте экрана. */
    async function zoom(next: number, anchor: number) {
        const x = anchor * pixels.value - scrollLeft.value

        scale.value = clampScale(next)
        await nextTick()
        scrollTo(anchor * pixels.value - x)
    }

    function timeAt(clientX: number) {
        const left = scroller.value?.getBoundingClientRect().left ?? 0

        return (clientX - left + scrollLeft.value) / pixels.value
    }

    function stopEdgeScroll() {
        clearInterval(edgeTimer)
        edgeTimer = undefined
    }

    /** Пока указатель у края, таймлайн едет сам. `onScroll` пересчитывает место под неподвижным указателем. */
    function edgeScroll(clientX: number, onScroll: () => void) {
        const box = scroller.value?.getBoundingClientRect()
        if (!box) return
        const edge = Math.min(EDGE, box.width / 6)

        const left = box.left + edge - clientX
        const right = clientX - (box.right - edge)
        const depth = Math.min(1, Math.max(left, right) / edge)

        edgeStep = depth > 0 ? Math.sign(right - left) * Math.ceil(EDGE_STEP * depth) : 0
        if (!edgeStep) return stopEdgeScroll()
        edgeTimer ??= setInterval(() => {
            const before = scrollLeft.value

            scrollTo(before + edgeStep)
            if (scrollLeft.value !== before) onScroll()
        }, EDGE_MS)
    }

    useEventListener(scroller, 'scroll', () => (scrollLeft.value = scroller.value?.scrollLeft ?? 0), { passive: true })
    onBeforeUnmount(stopEdgeScroll)

    return { scale, pixels, scrollLeft, width, range, isVisible, show, zoom, timeAt, edgeScroll, stopEdgeScroll }
}
