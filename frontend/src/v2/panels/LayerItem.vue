<script setup lang="ts">
import { computed } from 'vue'

import { type Layer, layerTitle } from '../layers'
import { TEXTS } from '../texts'
import type { Stage } from '../tracks'

/** На более узком элементе нет ни ручек, ни подписи: его не за что было бы тащить. */
const TRIM_WIDTH = 36
const GRIP_WIDTH = 14

/** Элемент на слое: картинка, текст или фигура. */
const props = defineProps<{
    layer: Layer
    left: number
    width: number
    /** На сколько слоёв ниже своего его сейчас держат. */
    drop: number
    /** Время начала и конца. */
    time: string
    stage: Stage
    selected: boolean
    dragged: boolean
    /** Почему слои сейчас нельзя менять. */
    hint?: string
}>()

const title = computed(() => (props.layer.missing ? TEXTS.noPicture : layerTitle(props.layer.look)))
const reason = computed(
    () => props.hint ?? (props.stage === 'past' ? TEXTS.past : props.stage === 'now' ? TEXTS.onAir : ''),
)
const canMove = computed(() => !props.hint && props.stage === 'future')
/** Ширина зоны захвата у края, 0 — край не тянуть. */
const grip = computed(() => {
    if (props.hint || props.stage === 'past') return 0
    return props.width >= TRIM_WIDTH || props.dragged ? Math.min(GRIP_WIDTH, props.width / 3) : 0
})
</script>
<template>
    <div
        class="item"
        :class="{ sel: selected, lock: !canMove, old: stage === 'past', drag: dragged }"
        :data-kind="layer.missing ? 'missing' : layer.look.kind"
        :data-layer="layer.id"
        role="button"
        tabindex="0"
        :aria-pressed="selected"
        :aria-label="`${title}, ${time}`"
        :title="reason ? `${time}. ${reason}` : time"
        :style="{ left: `${left}px`, width: `${width}px`, '--drop': drop }"
    >
        <i v-if="grip && canMove" class="edge-grip" data-edge="start" :style="{ width: `${grip}px` }" />
        <span v-if="width >= TRIM_WIDTH">{{ title }}</span>
        <i v-if="grip" class="edge-grip end" data-edge="end" :style="{ width: `${grip}px` }" />
    </div>
</template>
