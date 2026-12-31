<script setup lang="ts">
import { useDocumentVisibility } from '@vueuse/core'
import { computed, ref, watch } from 'vue'

import { FRAME_HOLD_MS, pictureNote } from '../airPicture'
import { clockText, timer } from '../format'
import PultIcon from '../PultIcon.vue'
import { useBroadcast } from '../stores/broadcast'
import { usePultUi } from '../stores/ui'
import { TEXTS } from '../texts'
import type { OnAir } from '../types'
import { useAirCard } from '../useAirCard'
import { MAX_VOLUME_PERCENT, snapVolume } from '../volume'
import PreviewVideo from './PreviewVideo.vue'

/** Тише этого уровня индикатор пустой. */
const SILENCE_DB = -60
/** Время ролика идёт плавно, пока шаг не больше стольких секунд. Больше — это скачок. */
const SMOOTH_STEP_S = 2

const broadcast = useBroadcast()
const ui = usePultUi()
const preview = ref<'loading' | 'playing' | 'waiting' | 'error'>('loading')
const muted = ref(true)
const card = useAirCard()

const showsVideo = computed(() => broadcast.running === true && broadcast.previewUrl !== '')
const visibility = useDocumentVisibility()
const late = ref(false)
const note = computed(() => pictureNote({ online: broadcast.online, running: broadcast.running, late: late.value }))
const message = computed(() => {
    if (broadcast.running === null) return ''
    if (!broadcast.running) return TEXTS.stopped
    if (!broadcast.previewUrl) return 'Превью не настроено'
    if (preview.value === 'error') return note.value ? '' : 'Превью недоступно'
    return preview.value === 'loading' ? 'Загрузка…' : ''
})
/** Видео идёт своим потоком: без связи с сервером оно остаётся живым. */
const live = computed(() => showsVideo.value && preview.value === 'playing')
const status = computed(() => {
    if (!broadcast.online) {
        return broadcast.lastMessageAt === null ? { text: 'Подключение…', dot: 'conn' } : { text: 'Нет связи', dot: '' }
    }
    return broadcast.running ? { text: TEXTS.onAir, dot: 'live' } : { text: 'Остановлен', dot: '' }
})

/** Без связи время эфира стоит на последнем известном месте. */
const current = computed<OnAir | null>((last) =>
    broadcast.online || !broadcast.running ? broadcast.current : (last ?? broadcast.current),
)
const remaining = computed(() => {
    const seconds = current.value?.remaining

    return typeof seconds === 'number' ? timer(seconds) : ''
})
const clock = computed(() => (broadcast.clockSeconds === null ? '' : clockText(broadcast.clockSeconds)))
/** Время до следующей смены в эфире. Ноль — когда она будет, неизвестно, и полосы нет. */
const length = computed(() => current.value?.duration ?? 0)
const elapsed = computed(() => Math.min(length.value || Infinity, Math.max(0, current.value?.elapsed ?? 0)))
const timing = computed(() => {
    if (length.value) return `${timer(elapsed.value)} / ${timer(length.value)}`
    return elapsed.value ? `Идёт ${timer(elapsed.value)}` : ''
})
const progress = computed(() => (length.value > 0 ? (elapsed.value / length.value) * 100 : 0))
/** Новый ключ создаёт полосу заново: на другом ролике и при скачке времени она встаёт на место сразу. */
const barKey = ref(0)

const level = computed(() => {
    const peak = broadcast.online ? (broadcast.audio?.peak_db ?? SILENCE_DB) : SILENCE_DB

    return Math.min(1, Math.max(0, 1 - peak / SILENCE_DB))
})
const volume = computed(() => Math.round((broadcast.volume ?? 1) * 100))
const silent = computed(() => broadcast.volume === 0)
const canSetVolume = computed(
    () => broadcast.online && broadcast.canControl && broadcast.volume !== null && !ui.airLocked,
)
const hint = computed(() => {
    if (!broadcast.canControl) return TEXTS.noRights
    return ui.airLocked ? TEXTS.locked : undefined
})
const soundLabel = computed(() => (silent.value ? 'Включить звук эфира' : 'Выключить звук эфира'))
/** Ползунок тянут мышью или пальцем. С клавиатуры он не прилипает: шаг в 1% иначе не вышел бы из отметки. */
let dragging = false

function grabVolume() {
    dragging = true
    broadcast.rememberVolume()
}

function changeVolume(event: Event) {
    const slider = event.target as HTMLInputElement
    const percent = dragging ? snapVolume(Number(slider.value)) : Number(slider.value)

    // Громкость могла не измениться, тогда Vue не вернул бы ручку на отметку.
    slider.value = String(percent)
    broadcast.setVolume(percent / 100)
}

watch([() => current.value?.source, progress, elapsed], ([source, now, played], [lastSource, before, playedBefore]) => {
    if (source !== lastSource || now < before || played - playedBefore > SMOOTH_STEP_S) barKey.value++
})
// В фоновой вкладке браузер сам ставит видео на паузу, отсчёт начинаем с возвращения.
watch(
    [live, visibility],
    (_now, _before, onCleanup) => {
        late.value = false
        if (live.value || visibility.value === 'hidden') return
        const timer = setTimeout(() => (late.value = true), FRAME_HOLD_MS)

        onCleanup(() => clearTimeout(timer))
    },
    { immediate: true },
)
watch([showsVideo, () => broadcast.previewUrl], () => {
    preview.value = 'loading'
    muted.value = true
})
</script>
<template>
    <section class="view" aria-label="Экран эфира">
        <div class="scr">
            <div class="pic">
                <PreviewVideo
                    v-if="showsVideo"
                    :key="broadcast.previewUrl"
                    v-model:state="preview"
                    :src="broadcast.previewUrl"
                    :muted="muted"
                    :online="broadcast.online"
                    :card="card"
                />
                <div v-if="live" class="onair"><i />LIVE</div>
                <div v-else-if="note" class="onair away" role="status">{{ note }}</div>
                <span v-if="message" :class="{ veil: showsVideo }">{{ message }}</span>
                <button
                    v-if="showsVideo && (preview === 'playing' || preview === 'waiting')"
                    type="button"
                    class="mute"
                    :aria-pressed="!muted"
                    aria-label="Звук превью"
                    :title="muted ? 'Включить звук превью' : 'Выключить звук превью'"
                    @click="muted = !muted"
                >
                    <PultIcon :name="muted ? 'speakerOff' : 'speakerOn'" />
                </button>
            </div>
            <div
                class="pg"
                :class="{ blank: !length }"
                role="progressbar"
                aria-label="Прошло до следующей смены в эфире"
                aria-valuemin="0"
                aria-valuemax="100"
                :aria-valuenow="Math.round(progress)"
            >
                <i v-if="length" :key="barKey" :style="{ width: `${progress}%` }" />
            </div>
            <div class="cap">
                <b :title="current?.name">{{ current?.name }}</b>
                <span v-if="timing" class="num">{{ timing }}</span>
            </div>
        </div>
        <div class="info">
            <div class="st"><i class="dot" :class="status.dot" />{{ status.text }}</div>
            <dl>
                <div v-if="remaining">
                    <dt>Осталось</dt>
                    <dd class="num">{{ remaining }}</dd>
                </div>
                <div v-if="clock">
                    <dt>Время сервера</dt>
                    <dd class="num">{{ clock }}</dd>
                </div>
            </dl>
        </div>
        <div class="snd">
            <div class="met" aria-hidden="true"><i :style="{ transform: `scaleY(${1 - level})` }" /></div>
            <div class="vol">
                <input
                    type="range"
                    min="0"
                    :max="MAX_VOLUME_PERCENT"
                    aria-label="Громкость эфира"
                    :aria-valuetext="silent ? 'Звук выключен' : `${volume}%`"
                    :title="hint"
                    :value="volume"
                    :disabled="!canSetVolume"
                    @focus="broadcast.rememberVolume()"
                    @keydown="dragging = false"
                    @pointerdown="grabVolume"
                    @pointerup="dragging = false"
                    @pointercancel="dragging = false"
                    @input="changeVolume"
                />
            </div>
            <small class="num" :class="{ off: silent }">{{ silent ? 'Выкл.' : `${volume}%` }}</small>
            <button
                type="button"
                class="cut"
                :class="{ off: silent }"
                :aria-label="soundLabel"
                :title="hint ?? soundLabel"
                :disabled="!canSetVolume"
                @click="broadcast.toggleSound()"
            >
                <PultIcon :name="silent ? 'speakerOff' : 'speakerOn'" />
            </button>
        </div>
    </section>
</template>
<style>
/* Без длины полосы не видно, но место она держит: экран под ней не прыгает. */
.pult .pg.blank {
    visibility: hidden;
}
/* Имя пустеет, когда эфир остановлен: строка держит место. */
.pult .cap {
    min-height: 1.45em;
}
/* Колонка звука выше статуса, строки не должны растягиваться под неё. */
.pult .info {
    align-content: start;
}
.pult .snd {
    grid-template-rows: minmax(120px, 1fr) auto auto;
    .vol {
        position: relative;
    }
    /* Отметка 100%: ручка ползунка 16 px, её середина ходит от 8 px снизу до 8 px сверху. */
    .vol::before {
        content: '';
        position: absolute;
        inset: auto 1px calc(8px + (100% - 16px) * 100 / 150);
        height: 2px;
        margin-bottom: -1px;
        background: var(--muted);
    }
    .vol input {
        position: absolute;
        inset: 0;
        touch-action: none;
    }
    small.off {
        color: #ff8d97;
    }
    .cut {
        grid-column: 1/-1;
        display: grid;
        place-items: center;
        height: 40px;
        border-radius: 8px;
        background: var(--up);
    }
    .cut:hover:not(:disabled) {
        background: #474747;
    }
    .cut.off,
    .cut.off:hover:not(:disabled) {
        background: #b71c29;
    }
    .cut svg {
        width: 20px;
        height: 20px;
        fill: currentColor;
    }
}
@media (pointer: coarse), (max-width: 760px) {
}
.pult .pic {
    hlsjs-video {
        position: absolute;
        inset: 0;
        display: block;
        width: 100%;
        height: 100%;
    }
    .veil {
        background: #000000a6;
    }
    .away {
        z-index: 1;
        background: #000000d9;
    }
    .mute {
        position: absolute;
        right: 8px;
        bottom: 8px;
        display: grid;
        place-items: center;
        width: 40px;
        height: 40px;
        border-radius: 8px;
        background: #000000a6;
        color: #fff;
    }
    .mute:hover {
        background: #000000d9;
    }
    .mute svg {
        width: 21px;
        height: 21px;
        fill: currentColor;
    }
}
</style>
