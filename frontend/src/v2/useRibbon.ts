import { useEventListener } from '@vueuse/core'
import { computed, nextTick, onBeforeUnmount, ref, type Ref, watch } from 'vue'

import { daysBetween, shiftDay } from './format'
import { useBroadcast } from './stores/broadcast'
import { useSchedule } from './stores/schedule'
import { daysInView, pointToX, type Ribbon, type RibbonPoint, xToPoint } from './timeline'
import { useTimelineView } from './useTimelineView'

/** Сколько прошедших дней видно сразу. Дальше назад лента сдвигается, когда прокрутка остановилась. */
const PAST_DAYS = 7
/** Больше дней сразу не держим: на крупном масштабе лента стала бы слишком длинной для браузера. */
const MAX_DAYS = 24
/** Сколько дней должно остаться до края ленты. */
const RESERVE = 2
/** День, который пролетел мимо быстрее, не загружаем. */
const STAY_MS = 300
const SETTLE_MS = 150
/** Нужное место ставим не к самому краю, а немного правее. */
const LEFT_SHARE = 0.14
const LEFT_MAX = 130

/** Лента дней: где какой день, что рядом с экраном и куда прокрутить. */
export function useRibbon(scroller: Ref<HTMLElement | null>, held: () => boolean) {
    const broadcast = useBroadcast()
    const schedule = useSchedule()
    const view = useTimelineView(scroller)
    const { pixels, scrollLeft, width, range } = view
    const first = ref('')
    const ribbon = computed<Ribbon>(() => {
        const { dayLength } = broadcast
        const count = first.value ? Math.min(MAX_DAYS, daysBetween(first.value, schedule.lastDate) + 1) : 0

        return { first: first.value, count, dayLength, pixels: pixels.value }
    })
    const dayWidth = computed(() => broadcast.dayLength * pixels.value)
    const length = computed(() => ribbon.value.count * dayWidth.value)
    const maxScroll = computed(() => Math.max(0, length.value - width.value))
    /** Дни, которые надо рисовать, и соседние: ролик через полночь может прийти из них. */
    const drawn = computed(() =>
        daysInView(range.value.from * pixels.value, range.value.to * pixels.value, ribbon.value, 1),
    )
    const near = computed(() => daysInView(scrollLeft.value, scrollLeft.value + width.value, ribbon.value, 1))
    /** День в середине экрана. У края ленты середина до последнего дня может не дойти. */
    const middle = computed(() => dateAt(scrollLeft.value))
    const ready = computed(() => width.value > 0 && !!broadcast.today)
    const timers = new Map<string, ReturnType<typeof setTimeout>>()
    let settle: ReturnType<typeof setTimeout> | undefined
    /** Куда едет плавная прокрутка. */
    let goal: number | null = null

    const xOf = (point: RibbonPoint) => pointToX(point, ribbon.value)
    const pointAt = (clientX: number) => xToPoint(view.timeAt(clientX) * pixels.value, ribbon.value)

    function dateAt(left: number) {
        if (!first.value) return ''
        const end = left > 0 && left >= maxScroll.value - 1

        return xToPoint(end ? length.value - 1 : left + width.value / 2, ribbon.value).date
    }

    function glide(left: number, smooth = true) {
        const target = Math.min(maxScroll.value, Math.max(0, left))
        const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches

        if (!smooth || calm || Math.abs(target - scrollLeft.value) < 1) return view.scrollTo(target)
        goal = target
        scroller.value?.scrollTo({ left: target, behavior: 'smooth' })
    }

    /** Ставит начало ленты на другой день. То, что на экране, остаётся на месте. */
    async function moveFirst(date: string) {
        const shift = daysBetween(date, first.value) * dayWidth.value

        first.value = date
        await nextTick()
        view.scrollTo(scrollLeft.value + shift)
    }

    /** Добавляет дни с той стороны, где лента кончается. */
    function extend() {
        if (!first.value || held()) return
        const left = Math.floor(scrollLeft.value / dayWidth.value)
        const right = ribbon.value.count - Math.ceil((scrollLeft.value + width.value) / dayWidth.value)
        const hidden = daysBetween(shiftDay(first.value, ribbon.value.count - 1), schedule.lastDate)

        if (left < RESERVE) void moveFirst(shiftDay(first.value, -PAST_DAYS))
        else if (right < RESERVE && hidden > 0) void moveFirst(shiftDay(first.value, Math.min(PAST_DAYS, hidden)))
    }

    /** Показывает место на ленте. Середина экрана по возможности остаётся в том же дне: по ней подписан день. */
    async function show(point: RibbonPoint, smooth = true) {
        const index = daysBetween(first.value, point.date)

        if (index < 0 || index >= ribbon.value.count) {
            const last = shiftDay(schedule.lastDate, 1 - MAX_DAYS)
            const from = shiftDay(point.date, -PAST_DAYS)

            first.value = from < last ? from : last
            await nextTick()
            smooth = false
        }
        const x = xOf(point)
        const start = x - Math.min(width.value * LEFT_SHARE, LEFT_MAX)
        const dayEnd = xOf({ date: point.date, seconds: broadcast.dayLength }) - width.value / 2 - 1

        glide(Math.max(Math.min(start, dayEnd), x - width.value + LEFT_MAX), smooth)
    }

    const isVisible = (point: RibbonPoint) =>
        point.date >= first.value && view.isVisible(xOf(point) / pixels.value) && xOf(point) <= length.value

    /** Прокручивает на столько же дней, сколько раз нажали. */
    async function step(days: number) {
        let left = (goal ?? scrollLeft.value) + days * dayWidth.value

        if (left < 0) {
            left += PAST_DAYS * dayWidth.value
            await moveFirst(shiftDay(first.value, -PAST_DAYS))
        }
        glide(left)
    }

    function settled() {
        clearTimeout(settle)
        settle = setTimeout(() => {
            goal = null
            extend()
        }, SETTLE_MS)
    }

    useEventListener(scroller, 'scroll', settled, { passive: true })
    useEventListener(scroller, ['wheel', 'pointerdown'], () => (goal = null), { passive: true })
    watch(
        () => (ready.value ? broadcast.channel : null),
        async (channel) => {
            if (channel === null) return void (first.value = '')
            first.value = shiftDay(broadcast.today!, -PAST_DAYS)
            await nextTick()
            void show({ date: broadcast.today!, seconds: broadcast.position ?? 0 }, false)
        },
        { immediate: true, flush: 'post' },
    )
    watch(middle, (date) => date && (schedule.shown = date))
    watch(
        () => near.value.join(),
        () => {
            const dates = near.value

            for (const [date, timer] of timers) {
                if (dates.includes(date)) continue
                clearTimeout(timer)
                timers.delete(date)
            }
            schedule.near = schedule.near.filter((date) => dates.includes(date))
            for (const date of dates) {
                if (timers.has(date)) continue
                timers.set(
                    date,
                    setTimeout(() => (schedule.near = [...schedule.near, date]), STAY_MS),
                )
            }
        },
        { immediate: true },
    )
    onBeforeUnmount(() => {
        clearTimeout(settle)
        timers.forEach(clearTimeout)
        schedule.near = []
    })

    return { ...view, ribbon, length, drawn, xOf, pointAt, isVisible, show, step }
}
