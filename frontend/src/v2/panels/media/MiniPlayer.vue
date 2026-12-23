<script setup lang="ts">
import { computed, onMounted, useTemplateRef, watch } from 'vue'

import { durationText } from '../../media'
import PultIcon from '../../PultIcon.vue'
import type { MediaFile } from '../../types'
import { useFrame } from '../../useFrame'
import { clipMuted, useClipVideo } from './useClipVideo'

const props = defineProps<{
    file: MediaFile
    /** Откуда открыть. Новый объект — новый выбор, даже если место то же. */
    start: { seconds: number }
}>()
const emit = defineEmits<{ enlarge: [seconds: number, playing: boolean] }>()

const video = useTemplateRef('video')
const frame = useFrame(() => props.file.path)
const { loading, error, playing, time, open, seek, toggle, pause } = useClipVideo(video, () => props.file.path)
const position = computed(() => `${durationText(time.value)} / ${durationText(props.file.duration)}`)

function enlarge() {
    const wasPlaying = playing.value

    pause()
    emit('enlarge', time.value, wasPlaying)
}

watch([() => props.file.path, () => props.start], ([path], [previous]) => {
    if (path !== previous || error.value) return open(props.start.seconds)
    pause()
    seek(props.start.seconds)
})
onMounted(() => void open(props.start.seconds))
defineExpose({ toggle })
</script>
<template>
    <section class="mini" :aria-label="`Просмотр: ${file.name}`">
        <div class="shot">
            <video
                ref="video"
                playsinline
                preload="metadata"
                :muted="clipMuted"
                :poster="frame || undefined"
                @click="toggle"
            />
            <span class="num">{{ position }}</span>
            <p v-if="error" role="alert">
                {{ error }}
                <button type="button" @click="open(time)">Повторить</button>
            </p>
            <p v-else-if="loading && !frame" class="wait">Открываем ролик…</p>
            <slot v-if="!playing" />
        </div>
        <div class="ctl">
            <button
                type="button"
                class="ic"
                :aria-label="playing ? 'Пауза' : 'Играть'"
                :title="playing ? 'Пауза (пробел)' : 'Играть (пробел)'"
                @click="toggle"
            >
                <PultIcon :name="playing ? 'pause' : 'play'" />
            </button>
            <input
                type="range"
                min="0"
                step="0.1"
                aria-label="Перемотка"
                :max="file.duration"
                :value="time"
                :aria-valuetext="position"
                :disabled="!file.duration"
                @input="seek(Number(($event.target as HTMLInputElement).value))"
            />
            <button
                type="button"
                class="ic"
                aria-label="Звук ролика"
                :aria-pressed="!clipMuted"
                :title="clipMuted ? 'Включить звук ролика' : 'Выключить звук ролика'"
                @click="clipMuted = !clipMuted"
            >
                <PultIcon :name="clipMuted ? 'speakerOff' : 'speakerOn'" />
            </button>
            <button type="button" class="ic" aria-label="Открыть крупно" title="Открыть крупно" @click="enlarge">
                <PultIcon name="arrowsOut" />
            </button>
        </div>
    </section>
</template>
<style>
.pult .mini {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-height: 0;
    .shot {
        position: relative;
        flex: 0 1 137px;
        min-height: 60px;
        border-radius: 6px;
        background: #000;
        overflow: hidden;
    }
    .ctl {
        display: grid;
        grid-template-columns: 32px 1fr 32px 32px;
        gap: 4px;
        align-items: center;
        flex: none;
    }
    .ctl .ic {
        width: 32px;
        height: 32px;
    }
    .ctl .ic[aria-pressed]:not(:hover) {
        background: none;
    }
    .ctl .ic:hover {
        background: var(--up);
    }
    input {
        width: 100%;
        min-width: 0;
        accent-color: #ddd;
    }
    p {
        position: absolute;
        inset: 0;
        display: grid;
        place-content: center;
        justify-items: center;
        gap: 4px;
        margin: 0;
        padding: 6px;
        background: #000c;
        font-size: 13px;
        line-height: 1.3;
        text-align: center;
    }
    p button {
        text-decoration: underline;
        text-underline-offset: 2px;
    }
    p.wait {
        background: none;
        pointer-events: none;
    }
    @media (pointer: coarse), (max-width: 600px) {
        .ctl {
            grid-template-columns: 40px 1fr 40px 40px;
        }
        .ctl .ic,
        .ctl input,
        p button {
            min-width: 40px;
            height: 40px;
        }
    }
}
/* Кадр под курсором ложится на плеер, а без плеера — на низ панели, чтобы список не сдвигался. */
.pult .skim {
    position: absolute;
    inset: 0;
    background: #000;
    opacity: 0;
    pointer-events: none;
}
.pult .skim.ready {
    opacity: 1;
}
.pult .lib > .skim {
    inset: auto 8px 8px;
    height: 137px;
    border-radius: 6px;
    overflow: hidden;
}
.pult .mini,
.pult .skim {
    video {
        display: block;
        width: 100%;
        height: 100%;
        object-fit: contain;
    }
    .num {
        position: absolute;
        right: 4px;
        bottom: 4px;
        padding: 1px 6px;
        border-radius: 4px;
        background: #000b;
        font-size: 12px;
        pointer-events: none;
    }
}
@container (max-width: 960px) {
    .pult .lib > .skim {
        inset: auto 8px 8px auto;
        width: 164px;
        height: 92px;
    }
}
@container (min-width: 561px) and (max-width: 960px) {
    .pult .mini {
        display: grid;
        grid-template-columns: 164px 1fr;
        align-items: center;
        gap: 8px;
        .shot {
            height: 92px;
        }
    }
}
@container (max-width: 560px) {
    .pult .mini .shot {
        flex-basis: 190px;
    }
}
</style>
