<script setup lang="ts">
import { computed, useTemplateRef, watch } from 'vue'

import { framePlace, nearestFrame } from '../../strip'
import type { Strip } from '../../useStrip'

/** Кадр ленты, ближайший к `seconds`. */
const props = defineProps<{ strip: Strip; seconds: number }>()

const canvas = useTemplateRef('canvas')
const index = computed(() => nearestFrame(props.strip.times, props.seconds))

watch(
    [canvas, () => props.strip, index] as const,
    ([element, strip, frame]) => {
        const { picture, width, height } = strip
        const { x, y } = framePlace(strip, frame)

        element?.getContext('2d')?.drawImage(picture, x, y, width, height, 0, 0, width, height)
    },
    { flush: 'post', immediate: true },
)
</script>
<template>
    <canvas ref="canvas" class="strip" :width="strip.width" :height="strip.height" aria-hidden="true" />
</template>
<style>
.pult .strip {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    border-radius: inherit;
    object-fit: cover;
}
</style>
