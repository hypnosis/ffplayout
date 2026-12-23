<script setup lang="ts">
import { computed, onMounted, ref, shallowRef, useTemplateRef, watch } from 'vue'

import { getPreviewUrl } from '../../api'
import { type LayerBox, loadLayerFont, type Picture, type Size, sketchLayer } from '../../layerPicture'
import type { LayerLook } from '../../layers'
import { withPicture } from '../../picture'
import { useBroadcast } from '../../stores/broadcast'

/** Слой на кадре: та же отрисовка, что и в файле для эфира. */
const props = defineProps<{ look: LayerLook; canvas: Size }>()
const emit = defineEmits<{
    /** Где слой встал. `null` — картинка ещё не открыта. */
    placed: [box: LayerBox | null]
    failed: [failed: boolean]
}>()

const broadcast = useBroadcast()
const element = useTemplateRef('element')
const fontReady = ref(false)
const picture = shallowRef<Picture | null>(null)

const path = computed(() => (props.look.kind === 'graphic' ? (props.look.picture?.path ?? '') : ''))
const sketch = computed(() =>
    props.look.kind === 'text' && !fontReady.value ? null : sketchLayer(props.look, props.canvas, picture.value),
)
const style = computed(() => {
    if (!sketch.value) return undefined
    const { position, size } = sketch.value
    const [width, height] = props.canvas

    return {
        left: `${(position[0] / width) * 100}%`,
        top: `${(position[1] / height) * 100}%`,
        width: `${(size[0] / width) * 100}%`,
        height: `${(size[1] / height) * 100}%`,
    }
})

watch(
    path,
    async (wanted, _, onCleanup) => {
        let stale = false

        onCleanup(() => (stale = true))
        picture.value = null
        emit('failed', false)
        if (!wanted || broadcast.channel === null) return
        try {
            const url = await getPreviewUrl(broadcast.channel, wanted)
            const opened = await withPicture(url, true, async (image, width, height) => ({ image, width, height }))

            if (!stale) picture.value = opened
        } catch {
            if (!stale) emit('failed', true)
        }
    },
    { immediate: true },
)
watch(
    [element, sketch] as const,
    ([canvas, next]) => {
        if (!canvas || !next) return
        // Новый размер стирает холст и сбрасывает его настройки.
        canvas.width = next.size[0]
        canvas.height = next.size[1]
        next.paint(canvas.getContext('2d')!)
    },
    { flush: 'post', immediate: true },
)
watch(sketch, (next) => emit('placed', next), { immediate: true })

onMounted(() => void loadLayerFont().finally(() => (fontReady.value = true)))
</script>
<template>
    <canvas v-show="sketch" ref="element" class="img" :style="style" aria-hidden="true" />
</template>
