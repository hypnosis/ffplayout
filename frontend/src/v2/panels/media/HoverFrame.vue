<script setup lang="ts">
import { onBeforeUnmount, ref, useTemplateRef, watch } from 'vue'

import { durationText } from '../../media'
import type { MediaFile } from '../../types'
import { useClipVideo } from './useClipVideo'

/** Курсор, который просто проезжает по списку, ничего не загружает. */
const HOVER_DELAY_MS = 180

const props = defineProps<{ file: Pick<MediaFile, 'path'>; seconds: number }>()

const video = useTemplateRef('video')
const ready = ref(false)
const { open, unload, seek } = useClipVideo(video, () => props.file.path)
let delay: ReturnType<typeof setTimeout> | undefined

function show() {
    // До перемотки в нужное место здесь был бы первый кадр.
    if (!video.value?.seeking) ready.value = true
}

watch(
    () => props.file.path,
    () => {
        ready.value = false
        clearTimeout(delay)
        unload()
        delay = setTimeout(() => void open(props.seconds), HOVER_DELAY_MS)
    },
    { immediate: true },
)
watch(() => props.seconds, seek)
onBeforeUnmount(() => clearTimeout(delay))
</script>
<template>
    <div class="skim" :class="{ ready }" aria-hidden="true">
        <video ref="video" muted playsinline preload="metadata" @loadeddata="show" @seeked="show" />
        <span class="num">{{ durationText(seconds) }}</span>
    </div>
</template>
