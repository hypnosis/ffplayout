<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, useTemplateRef } from 'vue'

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
    type FramePoint,
    isLine,
    LINE_ENDS,
    type LineEnd,
    moveEnd,
    moveLook,
    resizeLook,
} from './placement'

/** Меньше этого сдвига — нажатие, а не перетаскивание. */
const THRESHOLD = 3
/** Тонкую линию пальцем не поймать: место захвата шире её самой, единицы кадра. */
const MIN_HIT = 9

/** Кадр эфира в начале слоя. Слой двигают и растягивают, остальные слои этого момента только видны. */
const props = defineProps<{ layer: Layer }>()
/** Выбранный конец линии. */
const end = defineModel<LineEnd>('end', { required: true })

const layers = useLayers()
const schedule = useSchedule()
const frame = useTemplateRef('frame')
const box = shallowRef<LayerBox | null>(null)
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
const boxStyle = computed(() => {
    if (!box.value) return undefined
    const { position, size } = box.value
    const [width, height] = layers.canvas

    return {
        left: `${(position[0] / width) * 100}%`,
        top: `${(position[1] / height) * 100}%`,
        width: `${(size[0] / width) * 100}%`,
        height: `${(size[1] / height) * 100}%`,
    }
})
/** Угол слоя. Если он за кадром, точка остаётся у края, чтобы за неё можно было взяться. */
const cornerStyle = computed(() => {
    if (!box.value) return undefined
    const { position, size } = box.value
    const [width, height] = layers.canvas

    return {
        left: `${Math.min(97, ((position[0] + size[0]) / width) * 100)}%`,
        top: `${Math.min(95, ((position[1] + size[1]) / height) * 100)}%`,
    }
})

function handleStyle(name: LineEnd) {
    const { x, y } = endHandle(line.value!, name, layers.canvas)

    return { left: `${x}%`, top: `${y}%` }
}

function changed(action: 'move' | 'resize' | LineEnd, by: FramePoint, straight: boolean) {
    if (action === 'move') return moveLook(grabbed, by)
    if (action === 'resize') return resizeLook(grabbed, by, layers.canvas)
    if (!isLine(grabbed)) return grabbed
    const from = endsOf(grabbed.line)[action]
    const to = { x: from.x + by.x, y: from.y + by.y }

    return { ...grabbed, line: moveEnd(grabbed.line, action, to, straight, layers.canvas) }
}

/** Слой, каким он был, когда его взяли. */
let grabbed = props.layer.look

function grab(event: PointerEvent, action: 'move' | 'resize' | LineEnd) {
    if (event.button || !event.isPrimary) return
    const { width, height } = frame.value!.getBoundingClientRect()
    const { clientX, clientY, pointerId } = event
    let moved = false

    if (action === 'start' || action === 'end') end.value = action
    grabbed = props.layer.look
    listeners?.abort()
    listeners = new AbortController()
    const { signal } = listeners
    const stop = (up: PointerEvent) => up.pointerId === pointerId && listeners?.abort()

    window.addEventListener(
        'pointermove',
        (move) => {
            if (move.pointerId !== pointerId) return
            const x = move.clientX - clientX
            const y = move.clientY - clientY

            if (!moved && Math.hypot(x, y) < THRESHOLD) return
            moved = true
            layers.editCard(changed(action, { x: (x / width) * 100, y: (y / height) * 100 }, move.shiftKey))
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
        <template v-for="item in visible" :key="item.id">
            <LayerImage
                v-if="item.id === layer.id"
                :look="item.look"
                :canvas="layers.canvas"
                @placed="box = $event"
                @failed="failed = $event"
            />
            <LayerImage v-else :look="item.look" :canvas="layers.canvas" />
        </template>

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

        <b class="when num">Кадр {{ schedule.timeText(point.seconds) }}</b>
        <p v-if="layer.missing" class="miss" role="status">{{ TEXTS.noPicture }}</p>
        <p v-else-if="failed" class="miss" role="status">Картинка не открылась</p>
    </div>
</template>
