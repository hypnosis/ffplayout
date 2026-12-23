<script setup lang="ts">
import { useEventListener } from '@vueuse/core'
import type { HlsJsVideoElement } from '@videojs/html/media/hlsjs-video'
import { onBeforeUnmount, shallowRef, watch } from 'vue'
import '@videojs/html/media/hlsjs-video'

import { livePlaylistRetry } from '@/composables/livePlaylistRetry'
import { useAuth } from '@/stores/auth'

/**
 * Отставание от края плейлиста в длинах сегмента: обычное и то, после которого экран переходит к краю.
 * Небольшое отставание hls.js догоняет ускорением.
 */
const SYNC_SEGMENTS = 3
const MAX_LATENCY_SEGMENTS = 5
const CATCH_UP_RATE = 1.1

/** Картинка эфира без своих кнопок. Обрывы чинит та же логика, что в старом плеере. */
const props = defineProps<{ src: string; muted: boolean }>()
const state = defineModel<'loading' | 'playing' | 'waiting' | 'error'>('state', { required: true })

const video = shallowRef<HlsJsVideoElement>()
/** Новое значение создаёт элемент заново и открывает поток с начала. */
const generation = shallowRef(0)
const retry = livePlaylistRetry(
    () => video.value,
    () => generation.value++,
)

function play() {
    // Беззвучное видео в фоновой вкладке браузер всё равно остановит.
    if (document.hidden && props.muted) return
    // Браузер мог не разрешить автозапуск, тогда остаётся первый кадр.
    void video.value?.play().catch(() => undefined)
}

function failed() {
    state.value = 'error'
    retry.error()
}

/** Картинка замерла: кончились данные или браузер поставил паузу. */
function frozen() {
    if (state.value === 'playing') state.value = 'waiting'
}

function waiting() {
    frozen()
    retry.waiting()
}

function playing() {
    state.value = 'playing'
    retry.progressed()
}

watch(video, (element) => {
    if (!element) return
    const auth = useAuth()

    element.muted = props.muted
    element.source = {
        src: props.src,
        type: 'application/x-mpegURL',
        engine: {
            hlsJs: {
                liveSyncDurationCount: SYNC_SEGMENTS,
                liveMaxLatencyDurationCount: MAX_LATENCY_SEGMENTS,
                maxLiveSyncPlaybackRate: CATCH_UP_RATE,
                async xhrSetup(xhr, url) {
                    // Превью может лежать на чужом адресе, ключ входа туда не отдаём.
                    if (new URL(url, location.href).origin !== location.origin) return
                    await auth.inspectToken()
                    // Заголовок можно добавить только к открытому запросу.
                    xhr.open('GET', url, true)
                    xhr.setRequestHeader('Authorization', `Bearer ${auth.jwtToken}`)
                },
            },
        },
    }
})
watch(
    () => props.muted,
    (muted) => {
        if (video.value) video.value.muted = muted
    },
)
// В фоновой вкладке браузер ставит видео на паузу.
useEventListener(document, 'visibilitychange', () => !document.hidden && play())
onBeforeUnmount(() => {
    retry.cancel()
    video.value?.pause()
})
</script>
<template>
    <hlsjs-video
        :key="`${src}:${generation}`"
        ref="video"
        playsinline
        @canplay="play"
        @playing="playing"
        @waiting="waiting"
        @pause="frozen"
        @error="failed"
    />
</template>
