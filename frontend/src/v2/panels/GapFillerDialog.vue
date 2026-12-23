<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useTemplateRef } from 'vue'

import { joinPath, listFileNames } from '../api'
import { lengthText } from '../format'
import { cardName, isImage, MIN_FILLER_SECONDS } from '../gapFiller'
import { baseName, IMAGE_TYPES, parentPath, withoutExtension } from '../media'
import { useBroadcast } from '../stores/broadcast'
import { useMedia } from '../stores/media'
import { TEXTS } from '../texts'
import type { ClipSource } from '../types'
import { useImageUpload } from '../useImageUpload'
import FrameThumb from './FrameThumb.vue'

/** Выбор заставки для одного промежутка. */
const props = defineProps<{
    title: string
    /** Что стоит сейчас, пустая строка — общая. */
    current: string
    /** Меняем заставку, которая уже идёт. */
    now: boolean
    disabled: boolean
    /** Время для картинки «Начало в…». Пусто — такого варианта нет. */
    cardFor?: string
}>()
const emit = defineEmits<{ choose: [media: ClipSource | null]; card: []; close: [] }>()

/** Сервер принимает не больше 16 запросов в секунду на всю страницу. */
const PAUSE_MS = 100
const SEARCH_FROM = 10
/** Вариант «Начало в…»: файла у него ещё нет. */
const CARD = ':card'

const broadcast = useBroadcast()
const media = useMedia()
const dialog = useTemplateRef('dialog')
const list = useTemplateRef('list')
const chosen = ref(props.current)
const search = ref('')
const images = ref<ClipSource[]>([])
const uploaded = ref<ClipSource[]>([])
const picker = useTemplateRef('picker')
const { name: uploadName, progress, problem, uploading, upload, cancel } = useImageUpload()
const loading = ref(true)
const failed = ref(false)
let closed = false

const files = computed<ClipSource[]>(() => {
    const videos = media.allFiles
        .filter((file) => file.duration >= MIN_FILLER_SECONDS)
        .map(({ path, name, duration }): ClipSource => ({ source: path, name, duration, kind: 'clip' }))

    const added = uploaded.value.map(({ source }) => source)

    // Загруженные сейчас — сверху: их и собирались поставить.
    return [...uploaded.value, ...videos, ...images.value.filter(({ source }) => !added.includes(source))]
})
const shown = computed(() => {
    const text = search.value.trim().toLowerCase()

    return text ? files.value.filter(({ source }) => source.toLowerCase().includes(text)) : files.value
})
const choice = computed(() => files.value.find(({ source }) => source === chosen.value) ?? null)
const canSave = computed(
    () =>
        !props.disabled &&
        chosen.value !== props.current &&
        (chosen.value === '' || chosen.value === CARD || choice.value !== null),
)

const details = ({ source, duration }: ClipSource) =>
    [isImage(source) ? 'картинка' : lengthText(duration), parentPath(source)].filter(Boolean).join(', ')

async function pick(event: Event) {
    const input = event.target as HTMLInputElement
    const file = input.files?.[0]

    // Иначе повторный выбор того же файла не вызвал бы событие.
    input.value = ''
    const image = file && (await upload(file))
    if (!image || closed) return
    uploaded.value.unshift(image)
    search.value = ''
    chosen.value = image.source
    await scrollToChosen()
}

async function scrollToChosen() {
    await nextTick()
    list.value?.querySelector('input:checked')?.scrollIntoView({ block: 'nearest' })
}

async function loadImages() {
    const found: ClipSource[] = []

    for (const folder of Object.keys(media.folders)) {
        for (const name of (await listFileNames(broadcast.channel!, folder)).filter(isImage)) {
            const source = joinPath(folder, name)

            found.push({ source, name: withoutExtension(baseName(source)), duration: 0, kind: 'clip' })
        }
        if (closed) return
        await new Promise((resolve) => setTimeout(resolve, PAUSE_MS))
    }
    images.value = found
}

async function load() {
    loading.value = true
    failed.value = false
    try {
        await media.loadAll()
        await loadImages()
    } catch {
        failed.value = true
    }
    failed.value ||= Object.keys(media.errors).length > 0
    loading.value = false
    await scrollToChosen()
}

function save() {
    if (!canSave.value) return
    if (chosen.value === CARD) emit('card')
    else emit('choose', choice.value)
    dialog.value?.close()
}

onMounted(() => {
    dialog.value?.showModal()
    void load()
})
onBeforeUnmount(() => (closed = true))
</script>
<template>
    <dialog ref="dialog" class="fill-dlg" aria-labelledby="pult-gap-filler" @close="emit('close')">
        <form @submit.prevent="save">
            <h2 id="pult-gap-filler">{{ title }}</h2>
            <p>
                {{
                    now
                        ? 'Зрители увидят замену сразу.'
                        : 'Только в этом промежутке. Файл повторится до следующего ролика.'
                }}
            </p>
            <input
                v-if="files.length > SEARCH_FROM"
                v-model="search"
                type="search"
                placeholder="Найти файл"
                aria-label="Найти файл"
            />
            <fieldset ref="list">
                <legend class="sr">Файл для заставки</legend>
                <label v-if="!search" class="fl">
                    <input v-model="chosen" type="radio" name="gap-filler" value="" />
                    <FrameThumb :source="broadcast.airFiller || broadcast.fillerSource" kind="clip" />
                    <span>
                        <b>Общая</b>
                        <small>{{ broadcast.fillerName }}</small>
                    </span>
                </label>
                <label v-if="cardFor && !search" class="fl">
                    <input v-model="chosen" type="radio" name="gap-filler" :value="CARD" />
                    <FrameThumb source="" kind="clip" />
                    <span>
                        <b>{{ cardName(cardFor) }}</b>
                        <small>время следующего ролика</small>
                    </span>
                </label>
                <label v-for="file in shown" :key="file.source" class="fl">
                    <input v-model="chosen" type="radio" name="gap-filler" :value="file.source" />
                    <FrameThumb :source="file.source" kind="clip" />
                    <span>
                        <b :title="file.name">{{ file.name }}</b>
                        <small :title="file.source">{{ details(file) }}</small>
                    </span>
                </label>
                <p v-if="loading">Загрузка…</p>
                <p v-else-if="failed">
                    Не все папки открылись.
                    <button type="button" class="again" @click="load">{{ TEXTS.retry }}</button>
                </p>
                <p v-else-if="search && !shown.length">Ничего не нашлось</p>
            </fieldset>
            <p v-if="uploading" class="up" role="status">
                <span>Загружаем «{{ uploadName }}»</span>
                <progress :value="progress" aria-label="Ход загрузки" />
                <button type="button" class="again" @click="cancel">Остановить</button>
            </p>
            <p v-else-if="problem" class="up bad" role="alert">{{ problem }}</p>
            <input ref="picker" type="file" hidden :accept="IMAGE_TYPES.join()" @change="pick" />
            <div>
                <button type="button" class="pbtn add" :disabled="disabled || uploading" @click="picker?.click()">
                    Загрузить картинку
                </button>
                <button type="button" class="pbtn" @click="dialog?.close()">{{ TEXTS.cancel }}</button>
                <button type="submit" class="pbtn blue" :disabled="!canSave">
                    {{ now ? 'Сменить сейчас' : 'Выбрать' }}
                </button>
            </div>
        </form>
    </dialog>
</template>
<style>
.pult .fill-dlg {
    .up {
        display: flex;
        gap: 8px;
        align-items: center;
        margin: 10px 0 0;
    }
    .up span {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    .up progress {
        flex: 1 1 60px;
        min-width: 60px;
        accent-color: var(--sel);
    }
    .up.bad {
        color: #ff8d97;
    }
    div:has(> .add) {
        flex-wrap: wrap;
    }
    .add {
        margin-right: auto;
    }
    input[type='search'] {
        width: 100%;
    }
    @media (max-width: 480px) {
        .add {
            width: 100%;
        }
    }
}
</style>
