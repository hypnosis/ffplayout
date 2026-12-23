<script setup lang="ts">
import { useEventListener } from '@vueuse/core'
import type { HlsJsVideoElement } from '@videojs/html/media/hlsjs-video'
import { onBeforeUnmount, shallowRef, watch } from 'vue'
import '@videojs/html/media/hlsjs-video'

import { livePlaylistRetry } from '@/composables/livePlaylistRetry'
import { useAuth } from '@/stores/auth'

/** Картинка эфира без своих кнопок. Обрывы чинит та же логика, что в старом плеере. */
const props = defineProps<{ src: string; muted: boolean }>()
const state = defineModel<'loading' | 'playing' | 'error'>('state', { required: true })

const video = shallowRef<HlsJsVideoElement>()
/** Новое значение создаёт элемент заново и открывает поток с начала. */
const generation = shallowRef(0)
const retry = livePlaylistRetry(
    () => video.value,
    () => generation.value++,
)

function play() {
    // Браузер мог не разрешить автозапуск, тогда остаётся первый кадр.
    void video.value?.play().catch(() => undefined)
}

function failed() {
    state.value = 'error'
    retry.error()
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
        @waiting="retry.waiting"
        @error="failed"
    />
</template>
