<script setup lang="ts">
import { computed, onMounted, useTemplateRef, watch } from 'vue'

import { durationText } from '../../media'
import PultIcon from '../../PultIcon.vue'
import { toClipSource } from '../../stores/media'
import type { ClipSource, MediaFile } from '../../types'
import { useFrame } from '../../useFrame'
import { clipMuted, useClipVideo } from './useClipVideo'

const props = defineProps<{
    file: MediaFile
    /** Место и состояние маленького плеера, из которого окно открыли. */
    start: { seconds: number; playing: boolean }
    /** Ролики списка в том порядке, в каком их видит пользователь. */
    files: readonly MediaFile[]
    canAdd: boolean
    addHint: string
}>()
const emit = defineEmits<{ show: [file: MediaFile]; add: [clip: ClipSource]; close: [seconds: number] }>()

const dialog = useTemplateRef('dialog')
const video = useTemplateRef('video')
const frame = useFrame(() => props.file.path)
const { loading, error, time, open, toggle } = useClipVideo(video, () => props.file.path)

const index = computed(() => props.files.findIndex((item) => item.path === props.file.path))
const previous = computed(() => props.files[index.value - 1])
const next = computed(() => (index.value < 0 ? undefined : props.files[index.value + 1]))
const details = computed(() => {
    const { duration, folder } = props.file
    const length = duration > 0 ? durationText(duration) : 'Длина неизвестна'

    return [length, folder.split('/').join(' / ')].filter(Boolean).join(' · ')
})

function show(file: MediaFile | undefined) {
    if (file) emit('show', file)
}

function add() {
    // Сообщение о времени старта видно только без окна.
    dialog.value?.close()
    emit('add', toClipSource(props.file))
}

function onKeydown(event: KeyboardEvent) {
    if (event.key === 'ArrowLeft') show(previous.value)
    else if (event.key === 'ArrowRight') show(next.value)
    else if (event.key === ' ' && !(event.target as HTMLElement).closest('button')) {
        if (!event.repeat) toggle()
    } else return
    event.preventDefault()
    event.stopPropagation()
}

watch(
    () => props.file.path,
    () => void open(),
)
onMounted(() => {
    dialog.value?.showModal()
    // Иначе фокус взял бы крестик, и пробел нажимал бы его.
    dialog.value?.focus()
    void open(props.start.seconds, props.start.playing)
})
</script>
<template>
    <dialog
        ref="dialog"
        class="peek-dlg"
        aria-labelledby="media-preview"
        tabindex="-1"
        @close="emit('close', time)"
        @click.self="dialog?.close()"
        @keydown.capture="onKeydown"
    >
        <section>
            <header>
                <h2 id="media-preview" :title="file.name">{{ file.name }}</h2>
                <small>Просмотр, не эфир</small>
                <button type="button" class="ic" aria-label="Закрыть" @click="dialog?.close()">×</button>
            </header>
            <figure>
                <video
                    ref="video"
                    controls
                    playsinline
                    preload="metadata"
                    :muted="clipMuted"
                    :poster="frame || undefined"
                    :aria-label="file.name"
                    @volumechange="clipMuted = video?.muted ?? clipMuted"
                />
                <figcaption v-if="error" role="alert">
                    {{ error }}
                    <button type="button" class="pbtn" @click="open(time)">Повторить</button>
                </figcaption>
                <figcaption v-else-if="loading" class="wait">Открываем ролик…</figcaption>
            </figure>
            <footer>
                <button
                    type="button"
                    class="ic"
                    aria-label="Предыдущий ролик"
                    title="Предыдущий (←)"
                    :disabled="!previous"
                    @click="show(previous)"
                >
                    <PultIcon name="caretLeft" />
                </button>
                <button
                    type="button"
                    class="ic"
                    aria-label="Следующий ролик"
                    title="Следующий (→)"
                    :disabled="!next"
                    @click="show(next)"
                >
                    <PultIcon name="caretRight" />
                </button>
                <span class="num" :title="details">{{ details }}</span>
                <small v-if="!canAdd">{{ addHint }}</small>
                <button type="button" class="pbtn blue" :disabled="!canAdd" :title="addHint" @click="add">
                    Поставить следующим
                </button>
            </footer>
        </section>
    </dialog>
</template>
<style>
.pult .peek-dlg {
    width: min(960px, calc(100% - 32px));
    padding: 0;
    outline: 0;
    overflow: hidden;
    section {
        padding: 14px;
    }
    header,
    footer {
        display: flex;
        align-items: center;
        gap: 8px;
    }
    h2 {
        margin: 0;
        font-size: 17px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    header small {
        flex: none;
        margin-right: auto;
        padding: 2px 8px;
        border-radius: 5px;
        background: var(--up);
        color: var(--muted);
        font-size: 13px;
    }
    header .ic {
        flex: none;
        font-size: 22px;
        line-height: 1;
    }
    figure {
        position: relative;
        margin: 10px 0;
    }
    video {
        display: block;
        width: 100%;
        aspect-ratio: 16/9;
        max-height: calc(100vh - 190px);
        border-radius: 6px;
        background: #000;
        object-fit: contain;
    }
    figcaption {
        position: absolute;
        inset: 0;
        display: grid;
        place-content: center;
        justify-items: center;
        gap: 12px;
        padding: 16px;
        border-radius: 6px;
        background: #000c;
        text-align: center;
    }
    figcaption.wait {
        background: none;
        pointer-events: none;
        text-shadow: 0 0 6px #000;
    }
    footer .ic {
        flex: none;
    }
    footer .num {
        margin-right: auto;
        color: var(--muted);
        font-size: 14px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    footer small {
        color: var(--muted);
        font-size: 13px;
    }
    footer .pbtn {
        flex: none;
    }
    @media (pointer: coarse), (max-width: 600px) {
        .ic,
        .pbtn {
            min-width: 40px;
            min-height: 40px;
        }
        footer {
            flex-wrap: wrap;
        }
        footer .pbtn {
            width: 100%;
        }
    }
}
</style>
