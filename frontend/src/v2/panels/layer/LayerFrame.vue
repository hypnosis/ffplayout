<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowReactive, shallowRef, useTemplateRef } from 'vue'

import { FRAME_UNITS, type LayerBox } from '../../layerPicture'
import { isShown, type Layer, layerPoint } from '../../layers'
import { useLayers } from '../../stores/layers'
import { useSchedule } from '../../stores/schedule'
import { TEXTS } from '../../texts'
import FramePlace from './FramePlace.vue'
import LayerImage from './LayerImage.vue'
import {
    endHandle,
    endsOf,
    type FrameBox,
    type FramePoint,
    frameTargets,
    isLine,
    LINE_ENDS,
    type LineEnd,
    NO_GUIDES,
    snapEnd,
    snapMove,
    type Snapped,
    snapResize,
    toFrameBox,
} from './placement'

/** Меньше этого сдвига — нажатие, а не перетаскивание. */
const THRESHOLD = 3
/** Тонкую линию пальцем не поймать: место захвата шире её самой, единицы кадра. */
const MIN_HIT = 9
/** Ближе стольких пикселей экрана край или центр прилипает. */
const SNAP_PIXELS = 6

/** Кадр эфира в начале слоя. Слой двигают и растягивают, остальные слои этого момента только видны. */
const props = defineProps<{ layer: Layer }>()
/** Выбранный конец линии. */
const end = defineModel<LineEnd>('end', { required: true })

const layers = useLayers()
const schedule = useSchedule()
const frame = useTemplateRef('frame')
/** Где стоит каждый элемент на кадре. */
const boxes = shallowReactive(new Map<number, FrameBox>())
const guides = shallowRef(NO_GUIDES)
const failed = ref(false)
let listeners: AbortController | undefined

const point = computed(() => layerPoint(props.layer.start))
const visible = computed(() =>
    layers.shown
        .filter((layer) => !layer.missing && (layer.id === props.layer.id || isShown(layer, props.layer.start)))
        .sort((a, b) => a.track - b.track),
)
const ratio = computed(() => `${layers.canvas[0]} / ${layers.canvas[1]}`)
const viewBox = computed(() => `0 0 ${FRAME_UNITS} ${(FRAME_UNITS * layers.canvas[1]) / layers.canvas[0]}`)
const line = computed(() => (isLine(props.layer.look) ? props.layer.look.line : null))
const box = computed(() => boxes.get(props.layer.id))
const boxStyle = computed(() => {
    if (!box.value) return undefined
    const { left, top, width, height } = box.value

    return { left: `${left}%`, top: `${top}%`, width: `${width}%`, height: `${height}%` }
})
/** Угол слоя. Если он за кадром, точка остаётся у края, чтобы за неё можно было взяться. */
const cornerStyle = computed(() => {
    if (!box.value) return undefined
    const { left, top, width, height } = box.value

    return { left: `${Math.min(97, left + width)}%`, top: `${Math.min(95, top + height)}%` }
})

function place(id: number, next: LayerBox | null) {
    if (next) boxes.set(id, toFrameBox(next, layers.canvas))
    else boxes.delete(id)
    if (next && id === props.layer.id) layers.fitPicked(next)
}

function handleStyle(name: LineEnd) {
    const { x, y } = endHandle(line.value!, name, layers.canvas)

    return { left: `${x}%`, top: `${y}%` }
}

/** Слой, каким он был, когда его взяли, и где он тогда стоял. */
let grabbed = props.layer.look
let grabbedBox: FrameBox | undefined

function changed(action: 'move' | 'resize' | LineEnd, by: FramePoint, straight: boolean, near: FramePoint): Snapped {
    const others = visible.value.flatMap(({ id }) => (id === props.layer.id ? [] : (boxes.get(id) ?? [])))
    const targets = frameTargets(others)
    const { canvas } = layers

    if (action === 'move' && grabbedBox) return snapMove(grabbed, by, grabbedBox, targets, near)
    if (action === 'resize' && box.value) {
        const now = { box: box.value, width: props.layer.look.w }

        return snapResize(grabbed, by, now, canvas, targets, near)
    }
    if (action === 'move' || action === 'resize' || !isLine(grabbed)) return { look: grabbed, guides: NO_GUIDES }
    const from = endsOf(grabbed.line)[action]

    return snapEnd(grabbed, action, { x: from.x + by.x, y: from.y + by.y }, straight, canvas, targets, near)
}

function grab(event: PointerEvent, action: 'move' | 'resize' | LineEnd) {
    if (event.button || !event.isPrimary) return
    const { width, height } = frame.value!.getBoundingClientRect()
    const { clientX, clientY, pointerId } = event
    let moved = false

    if (action === 'start' || action === 'end') end.value = action
    grabbed = props.layer.look
    grabbedBox = box.value
    listeners?.abort()
    listeners = new AbortController()
    const { signal } = listeners
    const near = { x: (SNAP_PIXELS / width) * 100, y: (SNAP_PIXELS / height) * 100 }

    signal.addEventListener('abort', () => (guides.value = NO_GUIDES))
    const stop = (up: PointerEvent) => up.pointerId === pointerId && listeners?.abort()

    window.addEventListener(
        'pointermove',
        (move) => {
            if (move.pointerId !== pointerId) return
            const x = move.clientX - clientX
            const y = move.clientY - clientY

            if (!moved && Math.hypot(x, y) < THRESHOLD) return
            moved = true
            const next = changed(action, { x: (x / width) * 100, y: (y / height) * 100 }, move.shiftKey, near)

            guides.value = next.guides
            layers.editCard(next.look)
        },
        { signal },
    )
    // Раньше карточки: этот Esc отменяет только перетаскивание.
    window.addEventListener(
        'keydown',
        (key) => {
            if (key.key !== 'Escape' || !moved) return
            key.preventDefault()
            key.stopPropagation()
            listeners?.abort()
            layers.editCard(grabbed)
        },
        { signal, capture: true },
    )
    window.addEventListener('pointerup', stop, { signal })
    window.addEventListener('pointercancel', stop, { signal })
}

onBeforeUnmount(() => listeners?.abort())
</script>
<template>
    <div ref="frame" class="frame" :style="{ aspectRatio: ratio }">
        <FramePlace :point="point" />
        <LayerImage
            v-for="item in visible"
            :key="item.id"
            :look="item.look"
            :canvas="layers.canvas"
            @placed="place(item.id, $event)"
            @failed="item.id === layer.id && (failed = $event)"
        />

        <template v-if="line">
            <svg class="grip-line" :viewBox="viewBox" preserveAspectRatio="none" aria-hidden="true">
                <line
                    :x1="`${line.x1}%`"
                    :y1="`${line.y1}%`"
                    :x2="`${line.x2}%`"
                    :y2="`${line.y2}%`"
                    :stroke-width="Math.max(line.width, MIN_HIT)"
                    @pointerdown="grab($event, 'move')"
                />
            </svg>
            <button
                v-for="{ name, title } in LINE_ENDS"
                :key="name"
                type="button"
                class="tip"
                :style="handleStyle(name)"
                :aria-label="title"
                :title="title"
                :aria-pressed="end === name"
                @pointerdown="grab($event, name)"
                @click="end = name"
            />
        </template>
        <template v-else-if="box && !layer.missing">
            <div class="held" :style="boxStyle" @pointerdown="grab($event, 'move')" />
            <i class="corner" :style="cornerStyle" @pointerdown="grab($event, 'resize')" />
        </template>

        <i v-if="guides.x !== null" class="guide" :style="{ left: `${guides.x}%` }" />
        <i v-if="guides.y !== null" class="guide flat" :style="{ top: `${guides.y}%` }" />

        <b class="when num">Кадр {{ schedule.timeText(point.seconds) }}</b>
        <p v-if="layer.missing" class="miss" role="status">{{ TEXTS.noPicture }}</p>
        <p v-else-if="failed" class="miss" role="status">Картинка не открылась</p>
    </div>
</template>
