import { onBeforeUnmount, type Ref, shallowRef, watch } from 'vue'

import type { ClipEdge } from './schedule'
import type { Carried, Landing } from './stores/schedule'
import type { Clip } from './types'

/** Сдвиг в пикселях, после которого нажатие становится перетаскиванием. */
const THRESHOLD = 4

export interface SpanDragView {
    /** Прокрутка ленты и слоёв, пиксели. */
    scrollLeft: Readonly<Ref<number>>
    scrollTop: Readonly<Ref<number>>
    timeAt: (clientX: number) => number
    edgeScroll: (clientX: number, onScroll: () => void, clientY?: number) => void
    stopEdgeScroll: () => void
}

export interface DragPoint {
    /** На сколько секунд увели указатель от места, где нажали. */
    shift: number
    clientX: number
    clientY: number
}

export interface SpanDrag {
    /** Спрашиваем, когда потянули, а не на простое нажатие. `false` — тащить нельзя. */
    begin: () => boolean
    move: (point: DragPoint) => void
    drop: () => void
    /** Перетаскивание отменили: Esc, замок или прокрутка пальцем. */
    cancel: () => void
    /** Нажали и отпустили, не потянув. */
    tap: () => void
    /** Тащат и по слоям: у верхнего и нижнего края они прокручиваются. */
    rows?: boolean
    /** Сейчас лента у края не едет. */
    still?: () => boolean
}

/** Указатель при перетаскивании отрезка времени: ролика, элемента или пустого места на слое. */
export function useSpanDrag(view: SpanDragView) {
    let stop: ((done: boolean) => void) | undefined
    /** Пересчитывает место под указателем. Есть, пока тащат. */
    let follow: (() => void) | undefined

    function start(event: PointerEvent, drag: SpanDrag) {
        stop?.(false)
        const { clientX, clientY, pointerId } = event
        const grabbed = view.timeAt(clientX)
        const listeners = new AbortController()
        const { signal } = listeners
        let moving = false
        let lastX = clientX
        let lastY = clientY

        stop = (done) => {
            stop = follow = undefined
            listeners.abort()
            view.stopEdgeScroll()
            if (moving) (done ? drag.drop : drag.cancel)()
            else if (done) drag.tap()
        }
        const update = () => drag.move({ shift: view.timeAt(lastX) - grabbed, clientX: lastX, clientY: lastY })
        const ours = (handler: (move: PointerEvent) => void) => (move: PointerEvent) => {
            if (move.pointerId === pointerId) handler(move)
        }

        window.addEventListener(
            'pointermove',
            ours((move) => {
                if (!moving && Math.hypot(move.clientX - clientX, move.clientY - clientY) < THRESHOLD) return
                if (!moving && !drag.begin()) return stop?.(false)
                moving = true
                follow = update
                lastX = move.clientX
                lastY = move.clientY
                update()
                if (drag.still?.()) view.stopEdgeScroll()
                else view.edgeScroll(lastX, update, drag.rows ? lastY : undefined)
            }),
            { signal },
        )
        window.addEventListener(
            'pointerup',
            ours(() => stop?.(true)),
            { signal },
        )
        window.addEventListener(
            'pointercancel',
            ours(() => stop?.(false)),
            { signal },
        )
        // Раньше остальных: этот Esc отменяет только перетаскивание, выбор и карточка остаются.
        window.addEventListener(
            'keydown',
            (key) => {
                if (key.key !== 'Escape' || !moving) return
                key.preventDefault()
                key.stopPropagation()
                stop?.(false)
            },
            { signal, capture: true },
        )
    }

    // Лента уехала под неподвижным указателем: её прокрутили колесом.
    watch([view.scrollLeft, view.scrollTop], () => follow?.())

    const cancel = () => stop?.(false)

    onBeforeUnmount(cancel)
    return { start, cancel }
}

/** Что будет с эфиром: перемотка ролика, старт с начала или с середины. */
export type AirMove = 'seek' | 'start' | 'middle'

export interface ClipDraft {
    id: string
    start: number
    duration: number
    /** Край, который тянут, и место в файле под ним. */
    edge?: ClipEdge
    at?: number
    /** Что несут и куда оно ляжет. Время тогда — от начала сегодняшнего дня. Строка — почему не ляжет. */
    carried?: Carried
    landing?: Landing | string
    /** Клип тащат по эфиру: отпустят — эфир изменится. */
    air?: AirMove
    /** На сколько пикселей клип подняли над дорожкой. Нет — поднимать нельзя: тянут край, элемент рядом или ведут пальцем. */
    lift?: number
    /** Клип вынесли выше таймлайна, отпустят — спросим об удалении. Здесь указатель в окне. */
    out?: { x: number; y: number }
}

export type ClipAction = 'move' | 'resize' | 'trimStart' | 'trimEnd'

export interface ClipDragOptions {
    /** Можно ли сдвинуть клип. */
    allowed: (clip: Clip, action: ClipAction) => boolean
    /** Каким станет клип, если отпустить его, сдвинув на `shift` секунд. */
    move: (clip: Clip, shift: number) => ClipDraft
    resize: (clip: Clip, shift: number) => ClipDraft
    trimStart: (clip: Clip, shift: number) => ClipDraft
    trimEnd: (clip: Clip, shift: number) => ClipDraft
    drop: (draft: ClipDraft, action: ClipAction) => void
    /** Указатель там, куда ролик выносят, чтобы удалить. */
    isOut: (clientY: number) => boolean
}

/** Перетаскивание клипа по таймлайну, обрезка его краёв и растягивание прямого эфира. До отпускания расписание не меняется. */
export function useClipDrag(view: SpanDragView, options: ClipDragOptions) {
    const draft = shallowRef<ClipDraft | null>(null)
    const pointer = useSpanDrag(view)

    /** `lifted: false` — клип едет вместе с элементом, за который взялись, и над полосой не поднимается. */
    function start(event: PointerEvent, clip: Clip, action: ClipAction, tap: () => void, { lifted = true } = {}) {
        const { clientY, pointerType } = event
        // Пальцем вверх прокручивают страницу, поэтому касанием не поднимаем и не убираем.
        const liftable = lifted && action === 'move' && pointerType !== 'touch'

        pointer.start(event, {
            begin: () => options.allowed(clip, action),
            move: (point) => {
                const next = options[action](clip, point.shift)

                if (liftable) {
                    next.lift = Math.max(0, clientY - point.clientY)
                    if (options.isOut(point.clientY)) next.out = { x: point.clientX, y: point.clientY }
                }
                draft.value = next
            },
            drop: () => {
                const result = draft.value

                draft.value = null
                if (result) options.drop(result, action)
            },
            cancel: () => (draft.value = null),
            tap,
            still: () => draft.value?.out !== undefined,
        })
    }

    return { draft, start, cancel: pointer.cancel }
}
