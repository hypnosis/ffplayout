import { onBeforeUnmount, ref } from 'vue'

import type { ClipEdge } from './schedule'
import type { Clip } from './types'

/** Сдвиг в пикселях, после которого нажатие становится перетаскиванием. */
const THRESHOLD = 4

export interface ClipDraft {
    id: string
    start: number
    duration: number
    /** Край, который тянут, и место в файле под ним. */
    edge?: ClipEdge
    at?: number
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
        const { clientX, clientY, pointerId } = event
        const grabbed = options.timeAt(clientX)
        let lastX = clientX

        listeners = new AbortController()
        const { signal } = listeners
        const update = () => (draft.value = options[action](clip, options.timeAt(lastX) - grabbed))
        const ours = (handler: (move: PointerEvent) => void) => (move: PointerEvent) => {
            if (move.pointerId === pointerId) handler(move)
        }

        window.addEventListener(
            'pointermove',
            ours((move) => {
                if (!draft.value && Math.hypot(move.clientX - clientX, move.clientY - clientY) < THRESHOLD) return
                if (!draft.value && !options.allowed(clip)) return finish()
                lastX = move.clientX
                update()
                options.edgeScroll(lastX, update)
            }),
            { signal },
        )
        window.addEventListener(
            'pointerup',
            ours(() => finish(action)),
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
