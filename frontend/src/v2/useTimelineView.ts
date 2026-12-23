import { useElementSize, useEventListener } from '@vueuse/core'
import { computed, nextTick, onBeforeUnmount, ref, type Ref } from 'vue'

import { clampScale, DEFAULT_SCALE, edgeDepth } from './timeline'

/** Запас по краям в пикселях, чтобы при прокрутке не мелькала пустота. */
const OVERSCAN = 400
const EDGE = 44
/** Чем ближе указатель к краю, тем быстрее, но не больше стольких пикселей за шаг. */
const EDGE_STEP = 12
/** То же для прокрутки слоёв вверх и вниз. */
const ROW_EDGE = 20
const ROW_EDGE_STEP = 4
const EDGE_MS = 16

/** Масштаб и прокрутка таймлайна. Время в секундах от начала ленты. */
export function useTimelineView(scroller: Ref<HTMLElement | null>) {
    const scale = ref(DEFAULT_SCALE)
    const scrollLeft = ref(0)
    const scrollTop = ref(0)
    const { width: fullWidth, height } = useElementSize(scroller)
    /** Сколько пикселей у краёв закрыто: слева названия, сверху шкала, снизу время маркера. Размеры задаёт v2.css. */
    const covered = computed(() => {
        const style = fullWidth.value && scroller.value ? getComputedStyle(scroller.value) : null
        const read = (name: string) => parseFloat(style?.getPropertyValue(name) ?? '') || 0

        return {
            left: read('--names'),
            top: read('--ruler'),
            bottom: read('--foot'),
        }
    })
    /** Ширина видимой части ленты. */
    const width = computed(() => Math.max(0, fullWidth.value - covered.value.left))
    /** Пикселей в секунде. */
    const pixels = computed(() => scale.value / 3600)
    const range = computed(() => ({
        from: Math.max(0, (scrollLeft.value - OVERSCAN) / pixels.value),
        to: (scrollLeft.value + width.value + OVERSCAN) / pixels.value,
    }))
    let edgeTimer: ReturnType<typeof setInterval> | undefined
    let edgeStep = { left: 0, top: 0 }

    function scrollTo(left: number) {
        const element = scroller.value
        if (!element) return
        element.scrollLeft = left
        scrollLeft.value = element.scrollLeft
    }

    function scrollRows(top: number) {
        const element = scroller.value
        if (!element) return
        element.scrollTop = top
        scrollTop.value = element.scrollTop
    }

    /** Прокручивает слои так, чтобы полоса целиком была видна между шкалой и нижним краем. */
    function showRow(row: HTMLElement) {
        const box = scroller.value?.getBoundingClientRect()
        if (!box) return
        const { top, bottom } = row.getBoundingClientRect()
        const above = box.top + covered.value.top - top
        const below = bottom - (box.top + height.value - covered.value.bottom)

        if (above > 0) scrollRows(scrollTop.value - above)
        else if (below > 0) scrollRows(scrollTop.value + below)
    }

    /** Где начинается видимая часть ленты, пиксели окна. */
    const viewLeft = () => (scroller.value?.getBoundingClientRect().left ?? 0) + covered.value.left

    function isVisible(time: number) {
        const x = time * pixels.value - scrollLeft.value

        return x >= 0 && x <= width.value
    }

    /** Меняет масштаб так, чтобы `anchor` оказался в `x` пикселях от края. Без `x` он остаётся на своём месте экрана. */
    async function zoom(next: number, anchor: number, x = anchor * pixels.value - scrollLeft.value) {
        scale.value = clampScale(next)
        await nextTick()
        scrollTo(anchor * pixels.value - x)
    }

    function timeAt(clientX: number) {
        return (clientX - viewLeft() + scrollLeft.value) / pixels.value
    }

    function stopEdgeScroll() {
        clearInterval(edgeTimer)
        edgeTimer = undefined
    }

    /**
     * Пока указатель у края, таймлайн едет сам, с `clientY` — и по слоям. `onScroll` пересчитывает место под
     * неподвижным указателем.
     */
    function edgeScroll(clientX: number, onScroll: () => void, clientY?: number) {
        const box = scroller.value?.getBoundingClientRect()
        if (!box) return
        const { left, top, bottom } = covered.value
        const side = edgeDepth(clientX, box.left + left, box.left + left + width.value, Math.min(EDGE, width.value / 6))
        const rise =
            clientY === undefined ? 0 : edgeDepth(clientY, box.top + top, box.top + height.value - bottom, ROW_EDGE)
        const step = (depth: number, max: number) => Math.sign(depth) * Math.ceil(max * Math.abs(depth))

        edgeStep = { left: step(side, EDGE_STEP), top: step(rise, ROW_EDGE_STEP) }
        if (!edgeStep.left && !edgeStep.top) return stopEdgeScroll()
        edgeTimer ??= setInterval(() => {
            const before = [scrollLeft.value, scrollTop.value]

            if (edgeStep.left) scrollTo(scrollLeft.value + edgeStep.left)
            if (edgeStep.top) scrollRows(scrollTop.value + edgeStep.top)
            if (scrollLeft.value !== before[0] || scrollTop.value !== before[1]) onScroll()
        }, EDGE_MS)
    }

    useEventListener(
        scroller,
        'scroll',
        () => {
            scrollLeft.value = scroller.value?.scrollLeft ?? 0
            scrollTop.value = scroller.value?.scrollTop ?? 0
        },
        { passive: true },
    )
    onBeforeUnmount(stopEdgeScroll)

    return {
        scale,
        pixels,
        scrollLeft,
        scrollTop,
        width,
        height,
        range,
        scrollTo,
        scrollRows,
        showRow,
        viewLeft,
        isVisible,
        zoom,
        timeAt,
        edgeScroll,
        stopEdgeScroll,
    }
}
