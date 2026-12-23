<script setup lang="ts">
import { useEventListener } from '@vueuse/core'
import type { HlsJsVideoElement } from '@videojs/html/media/hlsjs-video'
import { computed, onBeforeUnmount, ref, shallowRef, useTemplateRef, watch } from 'vue'
import '@videojs/html/media/hlsjs-video'

import { useAuth } from '@/stores/auth'
import { airPicture } from '../airPicture'

/**
 * Отставание от края плейлиста в длинах сегмента: обычное и то, после которого экран переходит к краю.
 * Небольшое отставание hls.js догоняет ускорением.
 */
const SYNC_SEGMENTS = 3
const MAX_LATENCY_SEGMENTS = 5
const CATCH_UP_RATE = 1.1

/**
 * Картинка эфира без своих кнопок. Пока поток стоит, поверх лежит последний кадр, а потом заставка. Они уходят, только
 * когда новый поток заиграл.
 */
const props = defineProps<{
    src: string
    muted: boolean
    /** Есть ли связь с сервером. */
    online: boolean
    /** Заставка на время обрыва. Пустая строка — её нет. */
    card: string
}>()
const state = defineModel<'loading' | 'playing' | 'waiting' | 'error'>('state', { required: true })

const video = shallowRef<HlsJsVideoElement>()
const frame = useTemplateRef('frame')
/** Новое значение создаёт элемент заново и открывает поток с начала. */
const generation = shallowRef(0)
/** Картинка уже шла: есть что держать на экране. */
const played = ref(false)
const hasFrame = ref(false)
/** Поток открыли заново, прежней картинки под кадром больше нет. */
const reopened = ref(false)
const late = ref(false)
/** Последний фрагмент плейлиста, на котором картинка встала. */
let stoppedAt: number | undefined

const stands = computed(() => played.value && state.value !== 'playing')
const showsCard = computed(
    () => stands.value && props.card !== '' && (late.value || (reopened.value && !hasFrame.value)),
)
const picture = airPicture({
    reopen() {
        const element = video.value

        // Данные есть, но браузер не разрешил автозапуск: новый поток тут не поможет.
        if (element?.paused && element.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) return play()
        keepFrame()
        reopened.value = true
        generation.value++
    },
    late: () => (late.value = true),
    arriving: () => reopened.value && (video.value?.readyState ?? 0) > HTMLMediaElement.HAVE_NOTHING,
})

const lastFragment = () => video.value?.engine?.latestLevelDetails?.endSN
/** Беззвучное видео в фоновой вкладке браузер всё равно остановит. */
const isIdle = () => document.hidden && props.muted

function play() {
    if (isIdle()) return
    // Браузер мог не разрешить автозапуск, тогда остаётся первый кадр.
    void video.value?.play().catch(() => undefined)
}

/** Снимает последний кадр, пока он ещё на экране. */
function keepFrame() {
    const source = video.value?.shadowRoot?.querySelector('video')
    const canvas = frame.value

    if (hasFrame.value || reopened.value || !played.value || !source || !canvas) return
    if (source.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || !source.videoWidth) return
    canvas.width = source.videoWidth
    canvas.height = source.videoHeight
    canvas.getContext('2d')?.drawImage(source, 0, 0)
    hasFrame.value = true
}

/** Картинка замерла: кончились данные или браузер поставил паузу. */
function stop() {
    if (state.value !== 'playing') return
    state.value = 'waiting'
    stoppedAt = lastFragment()
    keepFrame()
    picture.stop()
    if (isIdle()) picture.cancel()
}

function failed() {
    stop()
    if (!played.value) state.value = 'error'
    picture.fail()
}

/** Картинка пошла. У нового потока ждём, пока сдвинется время: до этого экран ещё чёрный. */
function progressed(event: Event) {
    const element = video.value

    if (state.value === 'playing' || !element || element.paused || element.seeking) return
    if (element.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) return
    if (reopened.value) {
        if (event.type === 'playing') return
        // Плейлист не обновился: сервер отдаёт то, что уже показали.
        if (stoppedAt !== undefined && lastFragment() === stoppedAt) return
    }
    state.value = 'playing'
    played.value = true
    hasFrame.value = reopened.value = late.value = false
    picture.play()
}

function visibilityChanged() {
    if (document.hidden) {
        if (isIdle() && state.value !== 'playing') picture.cancel()
        return
    }
    late.value = false
    picture.resume()
    play()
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
watch(
    () => props.online,
    (online) => online && picture.retryNow(),
)
useEventListener(window, 'online', () => picture.retryNow())
// В фоновой вкладке браузер ставит видео на паузу.
useEventListener(document, 'visibilitychange', visibilityChanged)
onBeforeUnmount(() => {
    picture.dispose()
    video.value?.pause()
})
</script>
<template>
    <hlsjs-video
        :key="generation"
        ref="video"
        playsinline
        @canplay="play"
        @playing="progressed"
        @timeupdate="progressed"
        @waiting="stop"
        @pause="stop"
        @error="failed"
    />
    <canvas v-show="stands && hasFrame" ref="frame" class="hold" aria-hidden="true" />
    <img v-if="card" v-show="showsCard" class="hold" :src="card" alt="" />
    <i v-if="stands && !showsCard" class="spin" role="status" aria-label="Загрузка" />
</template>
<style>
.pult .pic {
    .hold {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        object-fit: contain;
        background: #000;
    }
    .spin {
        position: absolute;
        inset: 0;
        width: 44px;
        height: 44px;
        margin: auto;
        background: #000000a6;
        border: 4px solid #ffffff59;
        border-top-color: #fff;
        border-radius: 50%;
        opacity: 0;
        /* Короткое ожидание не показываем: кольцо мигало бы при каждой заминке. */
        animation:
            air-spin 0.9s linear infinite,
            air-spin-show 0s 0.2s forwards;
    }
}
@keyframes air-spin {
    to {
        transform: rotate(1turn);
    }
}
@keyframes air-spin-show {
    to {
        opacity: 1;
    }
}
@media (prefers-reduced-motion: reduce) {
    .pult .pic .spin {
        animation: air-spin-show 0s 0.2s forwards;
    }
}
</style>
