<script setup lang="ts">
import { computed } from 'vue'

import { type Layer, layerTitle } from '../layers'
import PultIcon from '../PultIcon.vue'
import { TEXTS } from '../texts'
import type { Grip, Stage } from '../tracks'

/** На более узком элементе подпись не прочитать. */
const TITLE_WIDTH = 36

/** Элемент на слое: картинка, текст или фигура. */
const props = defineProps<{
    layer: Layer
    left: number
    width: number
    /** Зоны захвата у краёв. */
    grips: { start: Grip; end: Grip }
    /** На сколько слоёв ниже своего его сейчас держат. */
    drop: number
    /** Время начала и конца. */
    time: string
    stage: Stage
    selected: boolean
    dragged: boolean
    /** Почему слои сейчас нельзя менять. */
    hint?: string
    /** Почему сервер его не показывает. */
    problem?: string
}>()

const title = computed(() => (props.layer.missing ? TEXTS.noPicture : layerTitle(props.layer.look)))
const reason = computed(() => props.hint ?? (props.stage === 'now' ? TEXTS.onAir : ''))
/** Подсказка: время и почему элемент не выходит или не двигается. */
const about = computed(() => [props.time, props.problem, reason.value].filter(Boolean).join('. '))
/** Прошедший тоже берут: вперёд поедет его копия. */
const canMove = computed(() => !props.hint && props.stage !== 'now')
const canStretch = computed(() => !props.hint && props.stage !== 'past')
const gripStyle = ({ inside, outside }: Grip) => ({ '--in': `${inside}px`, '--out': `${outside}px` })
</script>
<template>
    <div
        class="item"
        :class="{ sel: selected, lock: !canMove, old: stage === 'past', drag: dragged, failed: problem }"
        :data-kind="layer.missing ? 'missing' : layer.look.kind"
        :data-layer="layer.id"
        role="button"
        tabindex="0"
        :aria-pressed="selected"
        :aria-label="problem ? `${title}, ${time}. ${problem}` : `${title}, ${time}`"
        :title="about"
        :style="{ left: `${left}px`, width: `${width}px`, '--drop': drop }"
    >
        <i v-if="canMove && canStretch" class="edge-grip" data-edge="start" :style="gripStyle(grips.start)" />
        <span v-if="width >= TITLE_WIDTH"><PultIcon v-if="problem" name="warning" />{{ title }}</span>
        <i v-if="canStretch" class="edge-grip end" data-edge="end" :style="gripStyle(grips.end)" />
    </div>
</template>
