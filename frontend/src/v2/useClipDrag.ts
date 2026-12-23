import { onBeforeUnmount, ref } from 'vue'

import type { ClipEdge } from './schedule'
import type { Clip } from './types'

/** Сдвиг в пикселях, после которого нажатие становится перетаскиванием. */
const THRESHOLD = 4
/** На сколько пикселей вверх увести ролик, чтобы убрать его. На высокой дорожке — на её высоту. */
const OUT_MIN = 60

/** Что будет с эфиром: перемотка ролика, старт с начала или с середины. */
export type AirMove = 'seek' | 'start' | 'middle'

export interface ClipDraft {
    id: string
    start: number
    duration: number
    /** Край, который тянут, и место в файле под ним. */
    edge?: ClipEdge
    at?: number
    /** Клип тащат по эфиру: отпустят — эфир изменится. */
    air?: AirMove
    /** На сколько пикселей клип подняли над дорожкой. Нет — поднимать нельзя: тянут край или ведут пальцем. */
    lift?: number
    /** Клип утащили вверх, отпустят — уберём. Здесь указатель в окне. */
    out?: { x: number; y: number }
}

export type ClipAction = 'move' | 'resize' | 'trimStart' | 'trimEnd'

export interface ClipDragOptions {
    /** Можно ли сдвинуть клип. Спрашиваем, когда его потянули, а не на простое нажатие. */
    allowed: (clip: Clip) => boolean
    /** Каким станет клип, если отпустить его, сдвинув на `shift` секунд. */
    move: (clip: Clip, shift: number) => ClipDraft
    resize: (clip: Clip, shift: number) => ClipDraft
    trimStart: (clip: Clip, shift: number) => ClipDraft
    trimEnd: (clip: Clip, shift: number) => ClipDraft
    drop: (draft: ClipDraft, action: ClipAction) => void
    /** Нажали и отпустили, не потянув. */
    tap: (clientX: number) => void
    timeAt: (clientX: number) => number
    edgeScroll: (clientX: number, onScroll: () => void) => void
    stopEdgeScroll: () => void
}

/** Перетаскивание клипа по таймлайну, обрезка его краёв и растягивание прямого эфира. До отпускания расписание не меняется. */
export function useClipDrag(options: ClipDragOptions) {
    const draft = ref<ClipDraft | null>(null)
    let listeners: AbortController | undefined

    function finish(action?: ClipAction) {
        const result = draft.value

        listeners?.abort()
        listeners = undefined
        options.stopEdgeScroll()
        draft.value = null
        if (result && action) options.drop(result, action)
    }

    function start(event: PointerEvent, clip: Clip, action: ClipAction) {
        finish()
        const { clientX, clientY, pointerId, pointerType } = event
        const outShift = Math.max(
            OUT_MIN,
            (event.target as HTMLElement).closest<HTMLElement>('.clip')?.offsetHeight ?? 0,
        )
        const grabbed = options.timeAt(clientX)
        // Пальцем вверх прокручивают страницу, поэтому касанием не поднимаем и не убираем.
        const liftable = action === 'move' && pointerType !== 'touch'
        let lastX = clientX
        let lastY = clientY

        listeners = new AbortController()
        const { signal } = listeners
        const update = () => {
            const next = options[action](clip, options.timeAt(lastX) - grabbed)

            if (liftable) {
                next.lift = Math.max(0, clientY - lastY)
                if (next.lift >= outShift) next.out = { x: lastX, y: lastY }
            }
            draft.value = next
        }
        const ours = (handler: (move: PointerEvent) => void) => (move: PointerEvent) => {
            if (move.pointerId === pointerId) handler(move)
        }

        window.addEventListener(
            'pointermove',
            ours((move) => {
                if (!draft.value && Math.hypot(move.clientX - clientX, move.clientY - clientY) < THRESHOLD) return
                if (!draft.value && !options.allowed(clip)) return finish()
                lastX = move.clientX
                lastY = move.clientY
                update()
                if (draft.value?.out) options.stopEdgeScroll()
                else options.edgeScroll(lastX, update)
            }),
            { signal },
        )
        window.addEventListener(
            'pointerup',
            ours(() => {
                const tapped = !draft.value

                finish(action)
                if (tapped) options.tap(clientX)
            }),
            { signal },
        )
        window.addEventListener(
            'pointercancel',
            ours(() => finish()),
            { signal },
        )
        window.addEventListener('keydown', (key) => key.key === 'Escape' && finish(), { signal })
    }

    onBeforeUnmount(() => finish())
    return { draft, start, cancel: () => finish() }
}
