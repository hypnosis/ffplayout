<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, shallowRef, watch } from 'vue'
import type { HlsJsVideoElement } from '@videojs/html/media/hlsjs-video'
import '@videojs/html/audio/player'
import '@videojs/html/audio/neutral-skin'
import '@videojs/html/video/player'
import '@videojs/html/video/neutral-skin'
import '@videojs/html/live-video/player'
import '@videojs/html/live-video/neutral-skin'
import '@videojs/html/media/hlsjs-video'
import { livePlaylistRetry } from '@/composables/livePlaylistRetry'
import { useAuth } from '@/stores/auth'

// Keep Vue's self-component resolution distinct from the <video-player> element.
defineOptions({ name: 'VideoPlayback' })

const props = withDefaults(
    defineProps<{
        src: string
        type?: string
        live?: boolean
        audio?: boolean
        preload?: 'auto' | 'metadata'
        // HLS requests carry the session token, for media served only to signed-in users.
        authorized?: boolean
    }>(),
    { live: false, audio: false, preload: 'auto', authorized: false },
)
const media = shallowRef<HTMLMediaElement | HlsJsVideoElement>()
defineExpose({ media })
const generation = shallowRef(0)
const hls = computed(() => /mpegurl/i.test(props.type ?? '') || /\.m3u8(?:[?#]|$)/i.test(props.src))
let resumeAfterRetry = false

function restoreVolume() {
    const saved = localStorage.getItem('volume')
    const volume = saved === null ? undefined : Number(saved)
    if (media.value && volume !== undefined && Number.isFinite(volume)) {
        media.value.volume = Math.min(1, Math.max(0, volume))
    }
}

function saveVolume() {
    if (media.value) localStorage.setItem('volume', String(media.value.volume))
}

const liveRetry = livePlaylistRetry(
    () => media.value,
    () => {
        resumeAfterRetry ||= media.value?.paused === false
        generation.value++
    },
)

function retryStream() {
    if (props.live) liveRetry.error()
}

function retryStalledStream() {
    if (props.live) liveRetry.waiting()
}

function resumeStream() {
    if (!resumeAfterRetry || !media.value) return
    resumeAfterRetry = false
    void media.value.play().catch(() => {
        // Browser autoplay policy may still require another explicit click.
    })
}

function authorizeRequests(element: HTMLMediaElement | HlsJsVideoElement | undefined) {
    if (!props.authorized || !element || !('source' in element)) return
    const auth = useAuth()
    element.source = {
        src: props.src,
        type: props.type,
        engine: {
            hlsJs: {
                async xhrSetup(xhr, url) {
                    await auth.inspectToken()
                    // A header can be set only on an opened request.
                    xhr.open('GET', url, true)
                    xhr.setRequestHeader('Authorization', `Bearer ${auth.jwtToken}`)
                },
            },
        },
    }
}

watch(media, restoreVolume, { flush: 'post' })
watch(media, authorizeRequests, { flush: 'post' })
watch(
    () => props.src,
    () => {
        liveRetry.cancel()
        resumeAfterRetry = false
    },
)

onMounted(restoreVolume)
onBeforeUnmount(() => {
    liveRetry.cancel()
    media.value?.pause()
    if (media.value instanceof HTMLMediaElement) {
        media.value.removeAttribute('src')
        media.value.load()
    }
    // Removing the custom element releases the HLS engine and its requests.
})
</script>
<template>
    <component :is="audio ? 'audio-player' : live ? 'live-video-player' : 'video-player'" class="block w-full">
        <component
            :is="audio ? 'audio-neutral-skin' : live ? 'live-video-neutral-skin' : 'video-neutral-skin'"
            class="block w-full"
            :class="{ 'aspect-video': !audio }"
        >
            <hlsjs-video
                v-if="hls"
                :key="`${src}:${generation}`"
                ref="media"
                :src="authorized ? undefined : src"
                :type="type"
                :preload="preload"
                playsinline
                @volumechange="saveVolume"
                @error="retryStream"
                @waiting="retryStalledStream"
                @playing="liveRetry.progressed"
                @pause="liveRetry.progressed"
                @seeking="liveRetry.progressed"
                @seeked="retryStalledStream"
                @canplay="resumeStream"
            />
            <audio v-else-if="audio" :key="src" ref="media" :src="src" :preload="preload" @volumechange="saveVolume" />
            <video v-else :key="src" ref="media" :src="src" :preload="preload" playsinline @volumechange="saveVolume" />
        </component>
    </component>
</template>
