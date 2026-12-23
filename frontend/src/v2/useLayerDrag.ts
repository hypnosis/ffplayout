import { computed, ref, shallowRef } from 'vue'

import { clockText, timer } from './format'
import {
    end as endOf,
    type Layer,
    type LayerPlace,
    layerPoint,
    moveLayers,
    resizeLayer,
    roomAt,
    snapInside,
    snappedTo,
    snapTargets,
    stretchLine,
    stretchTo,
} from './layers'
import { useBroadcast } from './stores/broadcast'
import { newLayerIds } from './layerSync'
import { useLayers } from './stores/layers'
import { useSchedule } from './stores/schedule'
import { usePultUi } from './stores/ui'
import { TEXTS } from './texts'
import { SNAP_PIXELS } from './timeline'
import { nearestRow, stageOf, xToTime } from './tracks'
import { type DragPoint, useSpanDrag } from './useClipDrag'
import type { useRibbon } from './useRibbon'

export type LayerAction = 'move' | 'start' | 'end'

/** Подпись у элемента, который тащат. */
export interface DragLabel {
    text: string
    time: number
    track: number
}

const NOTHING: ReadonlyMap<number, Layer> = new Map()

/** Перетаскивание элементов по времени и слоям, их краёв и пустого места. До отпускания слои не меняются. */
export function useLayerDrag(view: ReturnType<typeof useRibbon>, rows: () => HTMLElement[]) {
    const broadcast = useBroadcast()
    const layers = useLayers()
    const schedule = useSchedule()
    const ui = usePultUi()
    const pointer = useSpanDrag(view)
    /** Где сейчас элементы, которые тащат. */
    const moved = shallowRef(NOTHING)
    /** Копии, которые тащат: сами элементы остаются на месте. */
    const copies = shallowRef<readonly Layer[]>([])
    /** Элементы, которые пропадут, если отпустить. */
    const dropped = shallowRef<ReadonlySet<number>>(new Set())
    const action = ref<LayerAction | 'stretch' | null>(null)
    const label = shallowRef<DragLabel | null>(null)
    /** Место, которое протягивают. */
    const place = shallowRef<Required<LayerPlace> | null>(null)
    /** Время, к которому прилип край. */
    const line = ref<number | null>(null)
    /** Слои, куда встанут элементы. */
    const targets = computed(
        () => new Set(action.value === 'move' ? [...moved.value.values()].map(({ track }) => track) : []),
    )

    const timeText = (time: number) => clockText(broadcast.dayStart + layerPoint(time).seconds)
    /** Время под указателем на оси элементов. */
    const timeAt = (clientX: number) => xToTime(view.timeAt(clientX) * view.pixels.value, view.ribbon.value)

    function show(list: readonly Layer[]) {
        moved.value = list.length ? new Map(list.map((layer) => [layer.id, layer])) : NOTHING
    }

    /** Показывает, какими станут элементы, если ролик отпустить. `null` — как сейчас. */
    function preview(all: readonly Layer[] | null) {
        const { shown } = layers
        const [known, next] = [shown, all ?? shown].map((list) => new Set(list.map(({ id }) => id)))

        show((all ?? []).filter((layer) => !shown.includes(layer)))
        copies.value = (all ?? []).filter(({ id }) => !known!.has(id)).map((layer) => ({ ...layer }))
        dropped.value = new Set([...known!].filter((id) => !next!.has(id)))
    }

    function finish() {
        preview(null)
        action.value = label.value = place.value = line.value = null
    }

    /** Допуск прилипания в секундах. */
    const reach = () => SNAP_PIXELS / view.pixels.value

    /** Почему элементы не тащат: замок, нет прав или уже поздно. */
    function check(group: readonly Layer[], kind: LayerAction | 'copy', silent: boolean): boolean {
        const { limits } = layers
        if (!limits || (silent && kind === 'move' && group.some(layers.isPast))) return false
        const allowed = {
            copy: ['past', 'now', 'future'],
            end: ['now', 'future'],
            start: ['future'],
            move: ['past', 'future'],
        }[kind]
        const stuck = group.map((layer) => stageOf(layer, limits.from)).find((stage) => !allowed.includes(stage))

        // Палец по такому элементу прокручивает таймлайн, причина тут ни к чему.
        if (silent && (stuck || layers.editHint)) return false
        if (!layers.checkEdit()) return false
        if (stuck) ui.say(stuck === 'past' ? TEXTS.past : TEXTS.onAir)
        return !stuck
    }

    /** Берёт элемент за середину вместе с остальными выбранными или за край. */
    function grab(event: PointerEvent, layer: Layer, kind: LayerAction, tap: () => void) {
        const isCopy = event.altKey && kind === 'move'
        const newId = newLayerIds()
        const chosen = kind === 'move' ? layers.shown.filter(({ id }) => layers.selected.includes(id)) : [layer]
        // Прошедшие остаются на месте, вперёд едут их копии.
        const passed = kind === 'move' ? chosen.filter(layers.isPast) : []
        const group = chosen.map((item) => (isCopy || passed.includes(item) ? { ...item, id: newId() } : item))
        const copyIds = new Set(group.filter((item) => !chosen.includes(item)).map(({ id }) => id))
        const ownId = group[chosen.findIndex(({ id }) => id === layer.id)]?.id ?? layer.id
        const from = layers.tracks.findIndex(({ id }) => id === layer.track)
        let last: Layer[] | null = null
        /** Копию прошедшего держат там, где уже прошло. */
        let late = false

        const next = ({ shift, clientY }: DragPoint) => {
            const { shown, tracks, limits } = layers
            if (!limits) return null
            const { spans } = schedule
            const borders = { spans, tolerance: reach() }
            const targets = snapTargets(
                shown.filter(({ id }) => !group.some((item) => item.id === id)),
                spans,
            )
            /** Показывает линию, если края встали на цель. */
            const mark = (wanted: number[], placed: number[]) =>
                (line.value = snappedTo(wanted, placed, targets, borders.tolerance))

            late = passed.some(({ start }) => start + shift < limits.from - borders.tolerance)
            if (late) {
                line.value = null
                return null
            }
            if (kind === 'move') {
                const row = nearestRow(
                    clientY,
                    rows().map((element) => element.getBoundingClientRect()),
                )

                const result = moveLayers(group, { shift, rows: from - row }, shown, tracks, limits, borders)
                const edges = (list: readonly Layer[]) => list.flatMap((item) => [item.start, endOf(item)])

                mark(
                    edges(group).map((time) => time + shift),
                    edges(result ?? []),
                )
                return result
            }
            const edgeOf = (item: Layer) => (kind === 'start' ? item.start : endOf(item))
            const wanted = edgeOf(layer) + shift
            const result = resizeLayer(layer, kind, wanted, shown, limits, borders)

            mark([wanted], [edgeOf(result)])
            return [result]
        }

        pointer.start(event, {
            begin: () => {
                if (!check(chosen, isCopy ? 'copy' : kind, event.pointerType === 'touch')) return false
                action.value = kind
                copies.value = group.filter(({ id }) => copyIds.has(id))
                return true
            },
            move: (point) => {
                last = next(point)
                show(last ?? group)
                const own = moved.value.get(ownId)!

                label.value = {
                    text: late ? TEXTS.past : kind === 'move' ? timeText(own.start) : timer(own.duration),
                    time: kind === 'end' ? own.start + own.duration : own.start,
                    track: own.track,
                }
            },
            drop: () => {
                finish()
                if (late) ui.say(TEXTS.past)
                else if (last) {
                    const isNew = ({ id }: Layer) => copyIds.has(id)

                    layers.change(
                        last.filter((item) => !isNew(item)),
                        last.filter(isNew),
                    )
                }
            },
            cancel: finish,
            tap,
            rows: kind === 'move',
        })
    }

    /** Протягивает пустое место слоя от `anchor`. Без него только ждёт простого нажатия. */
    function stretch(
        event: PointerEvent,
        track: number,
        anchor: number | null,
        { done, tap }: { done: (place: LayerPlace) => void; tap: () => void },
    ) {
        const { limits } = layers
        const { spans } = schedule
        const room = anchor === null || !limits ? null : roomAt(layers.shown, track, anchor, limits, spans)
        const targets = snapTargets(layers.shown, spans)
        const pressed = timeAt(event.clientX)
        const stuck = room && snapInside(pressed, room, targets, reach())
        const from = stuck ?? anchor

        pointer.start(event, {
            begin: () => {
                if (!layers.checkEdit() || !room) return false
                action.value = 'stretch'
                return true
            },
            move: ({ clientX }) => {
                const time = timeAt(clientX)
                const span = stretchTo(from!, time, room!, targets, reach())

                line.value = stretchLine(span, time, stuck, targets, reach())
                place.value = { track, ...span }
                label.value = {
                    text: `${timeText(span.start)}–${timeText(span.end)}`,
                    time: (span.start + span.end) / 2,
                    track,
                }
            },
            drop: () => {
                const chosen = place.value

                finish()
                if (chosen) done(chosen)
            },
            cancel: finish,
            tap,
        })
    }

    return {
        moved,
        copies,
        action,
        label,
        place,
        line,
        targets,
        dropped,
        preview,
        timeAt,
        timeText,
        grab,
        stretch,
        cancel: pointer.cancel,
    }
}
