<script setup lang="ts">
import { computed } from 'vue'

import type { Layer, Track } from '../layers'
import PultIcon from '../PultIcon.vue'
import RemoveButton from '../RemoveButton.vue'
import { useLayers } from '../stores/layers'
import { TEXTS } from '../texts'
import { inRange, MIN_CLIP_WIDTH, type Ribbon, type TimeRange } from '../timeline'
import { stageOf, timeToX, toolsLeft } from '../tracks'
import LayerItem from './LayerItem.vue'
import TrackName from './TrackName.vue'

/** Уже этого до правого края экрана время у квадрата стоит слева. */
const TIME_ROOM = 120
const GHOST_WIDTH = 42

/** Слой: название слева и элементы на ленте. */
const props = defineProps<{
    track: Track
    /** Элементы этого слоя. */
    items: readonly Layer[]
    ribbon: Ribbon
    /** Что рисовать, секунды ленты. */
    range: TimeRange
    /** Правый край экрана, пиксели ленты. */
    viewRight: number
    /** Сколько пикселей ленты уже прошло. */
    past: number
    /** Где сейчас элементы, которые тащат. */
    moved: ReadonlyMap<number, Layer>
    /** Какой по счёту сверху слой с таким номером. */
    rows: ReadonlyMap<number, number>
    timeText: (time: number) => string
    /** Сюда встанет элемент, который тащат. */
    target: boolean
    /** Место будущего элемента. `open` — его уже выбрали. */
    ghost: { start: number; end?: number; open: boolean } | null
    /** На каком элементе показать «Дублировать» и «Удалить». */
    tools: number | null
}>()
const emit = defineEmits<{ remove: []; duplicate: [] }>()

const layers = useLayers()

const placed = computed(() =>
    props.items.map((layer) => {
        const now = props.moved.get(layer.id) ?? layer
        const left = timeToX(now.start, props.ribbon)
        const width = Math.max(MIN_CLIP_WIDTH - 2, now.duration * props.ribbon.pixels)

        return {
            layer: now,
            left,
            width,
            drop: (props.rows.get(now.track) ?? 0) - (props.rows.get(layer.track) ?? 0),
            dragged: now !== layer,
            time: `${props.timeText(now.start)}–${props.timeText(now.start + now.duration)}`,
            start: left / props.ribbon.pixels,
            duration: width / props.ribbon.pixels,
        }
    }),
)
/** Элемент, который держат пальцем, остаётся на экране, даже если лента уехала. */
const visible = computed(() => {
    const seen = new Set(inRange(placed.value, props.range))

    return placed.value.filter((item) => item.dragged || seen.has(item))
})
const stage = (layer: Layer) => stageOf(layer, layers.limits?.from ?? Infinity)
const hint = computed(() => layers.editHint)
const toolsPlace = computed(() => {
    const item = props.tools === null ? undefined : placed.value.find(({ layer }) => layer.id === props.tools)

    return item && !item.dragged ? `${toolsLeft(item, props.viewRight)}px` : null
})
const ghostPlace = computed(() => {
    if (!props.ghost) return null
    const { start, end } = props.ghost
    const left = timeToX(start, props.ribbon)
    const width = end === undefined ? GHOST_WIDTH : Math.max(2, (end - start) * props.ribbon.pixels)

    return {
        time: props.timeText(start),
        flip: props.viewRight - left < TIME_ROOM + GHOST_WIDTH,
        style: { left: `${end === undefined ? Math.min(left, props.viewRight - width) : left}px`, width: `${width}px` },
    }
})
</script>
<template>
    <div class="track">
        <div class="head">
            <TrackName :name="track.name" @rename="layers.renameTrack(track.id, $event)" />
            <RemoveButton
                class="x"
                :name="track.name"
                :hint="hint"
                :disabled="hint !== undefined"
                @click="layers.removeTrack(track.id)"
            />
        </div>
        <div
            class="strip-lane"
            :class="{ target, lock: hint !== undefined }"
            :data-track="track.id"
            tabindex="0"
            role="group"
            :aria-label="`${track.name}. Ввод добавляет элемент`"
            :title="hint"
        >
            <i class="past" :style="{ width: `${past}px` }" />
            <LayerItem
                v-for="item in visible"
                :key="item.layer.id"
                :layer="item.layer"
                :left="item.left"
                :width="item.width"
                :drop="item.drop"
                :time="item.time"
                :stage="stage(item.layer)"
                :selected="layers.selected.includes(item.layer.id)"
                :dragged="item.dragged"
                :hint="hint"
                :problem="layers.errors[item.layer.id]"
            />
            <div v-if="toolsPlace" class="tools" :style="{ left: toolsPlace }">
                <button
                    type="button"
                    :aria-label="TEXTS.duplicate"
                    :title="hint ?? TEXTS.duplicate"
                    :disabled="hint !== undefined"
                    @click="emit('duplicate')"
                >
                    <PultIcon name="copy" />
                </button>
                <RemoveButton class="bin" :hint="hint" :disabled="hint !== undefined" @click="emit('remove')" />
            </div>
            <div v-if="ghostPlace && ghost" class="place num" :class="{ open: ghost.open }" :style="ghostPlace.style">
                <PultIcon name="plus" />
                <span v-if="!ghost.open" :class="{ flip: ghostPlace.flip }">{{ ghostPlace.time }}</span>
            </div>
        </div>
    </div>
</template>
