import { onBeforeUnmount, reactive, readonly } from 'vue'

import type { ClipSource } from './types'

/** Сдвиг в пикселях, после которого нажатие становится перетаскиванием. */
const THRESHOLD = 4

export type DragItem =
    | { type: 'clip'; clip: ClipSource; path: string; image?: string }
    /** Прямой эфир: на таймлайн можно, в папку нельзя. */
    | { type: 'live'; clip: ClipSource }
    | { type: 'folder'; path: string; name: string }

export type DropKind = 'timeline' | 'folder'

export interface DropPoint {
    clientX: number
    clientY: number
    /** Элемент цели под указателем. */
    element: HTMLElement
}

export interface DropTarget {
    /** Указатель над целью. `false` — сюда нельзя. */
    over: (item: DragItem, point: DropPoint) => boolean
    /** Указатель ушёл или перетаскивание кончилось: убрать подсветку. */
    leave: () => void
    drop: (item: DragItem, point: DropPoint) => void
}

const state = reactive({
    item: null as DragItem | null,
    x: 0,
    y: 0,
    /** Над какой целью сейчас и примет ли она. */
    over: null as DropKind | null,
})
const targets = new Map<DropKind, DropTarget>()
let current: { target: DropTarget; point: DropPoint } | undefined
let finish: ((dropped: boolean) => void) | undefined

/** Что и где тащат. Призрак у указателя рисует V2View, если цель `timeline` не рисует место сама. */
export const drag = readonly(state)

/**
 * Панель объявляет себя целью. Область размечают атрибутом `data-drop="timeline"` или `data-drop="folder"`, путь папки
 * кладут рядом в `data-folder` и читают из `point.element.dataset.folder`.
 */
export function useDropTarget(kind: DropKind, target: DropTarget) {
    targets.set(kind, target)
    onBeforeUnmount(() => {
        if (targets.get(kind) === target) targets.delete(kind)
        cancelDrag()
    })
}

function locate(clientX: number, clientY: number) {
    const element = document.elementFromPoint(clientX, clientY)?.closest<HTMLElement>('[data-drop]')
    const kind = element?.dataset.drop as DropKind | undefined
    const target = kind && targets.get(kind)

    return element && target ? { kind, target, point: { clientX, clientY, element } } : undefined
}

function moveTo(clientX: number, clientY: number) {
    const found = locate(clientX, clientY)
    const accepted = found && state.item && found.target.over(state.item, found.point) ? found : undefined

    if (current && current.target !== accepted?.target) current.target.leave()
    if (found && !accepted) found.target.leave()
    current = accepted
    state.over = accepted?.kind ?? null
    state.x = clientX
    state.y = clientY
}

/** Прокрутили список под неподвижным указателем: цель под ним уже другая. */
export function refreshDrag() {
    if (state.item) moveTo(state.x, state.y)
}

export function cancelDrag() {
    finish?.(false)
}

/** Звать из `pointerdown`. Обычное нажатие остаётся нажатием, пока указатель не сдвинулся. */
export function startDrag(event: PointerEvent, item: DragItem) {
    if (event.button !== 0) return
    cancelDrag()
    const { clientX, clientY, pointerId } = event
    const listeners = new AbortController()
    const { signal } = listeners

    finish = (dropped) => {
        const result = current
        const moved = state.item

        finish = undefined
        current = undefined
        listeners.abort()
        state.item = state.over = null
        result?.target.leave()
        if (!moved) return
        // После перетаскивания браузер присылает click, строку под указателем он выбирать не должен.
        const swallow = (click: MouseEvent) => click.stopPropagation()
        window.addEventListener('click', swallow, { capture: true, once: true })
        setTimeout(() => window.removeEventListener('click', swallow, { capture: true }))
        if (dropped) result?.target.drop(moved, result.point)
    }
    const ours = (handler: (move: PointerEvent) => void) => (move: PointerEvent) => {
        if (move.pointerId === pointerId) handler(move)
    }

    window.addEventListener(
        'pointermove',
        ours((move) => {
            if (!state.item && Math.hypot(move.clientX - clientX, move.clientY - clientY) < THRESHOLD) return
            state.item = item
            moveTo(move.clientX, move.clientY)
        }),
        { signal },
    )
    window.addEventListener(
        'pointerup',
        ours(() => finish?.(true)),
        { signal },
    )
    window.addEventListener('pointercancel', ours(cancelDrag), { signal })
    window.addEventListener('keydown', (key) => key.key === 'Escape' && cancelDrag(), { signal })
}
