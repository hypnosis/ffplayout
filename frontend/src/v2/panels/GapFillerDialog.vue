<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useTemplateRef } from 'vue'

import { cardName, MIN_FILLER_SECONDS } from '../gapFiller'
import { type FileFilter, IMAGE_TYPES, isPicture, listFiles } from '../media'
import { useBroadcast } from '../stores/broadcast'
import { type MediaSelection, toClipSource, useMedia } from '../stores/media'
import { TEXTS } from '../texts'
import type { ClipSource } from '../types'
import { useImageUpload } from '../useImageUpload'
import FrameThumb from './FrameThumb.vue'
import MediaList from './media/MediaList.vue'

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

/** Вариант «Начало в…»: файла у него ещё нет. */
const CARD = ':card'

const broadcast = useBroadcast()
const media = useMedia()
const dialog = useTemplateRef('dialog')
const list = useTemplateRef('list')
const chosen = ref(props.current)
const view = ref<'folders' | 'all'>('all')
/** Картинка, загруженная сейчас. Список с ней мог не обновиться. */
const uploaded = ref<ClipSource | null>(null)
const picker = useTemplateRef('picker')
const { name: uploadName, progress, problem, uploading, upload, cancel } = useImageUpload()
let closed = false

const suits: FileFilter = (file) => isPicture(file) || file.duration >= MIN_FILLER_SECONDS

const selection = computed<MediaSelection | null>({
    get: (): MediaSelection => ({ type: 'file', path: chosen.value }),
    set: (item: MediaSelection | null) => (chosen.value = item?.path ?? props.current),
})
const choice = computed(() => {
    const file = listFiles(media.folders, suits).find(({ path }) => path === chosen.value)

    if (file) return toClipSource(file)
    return uploaded.value?.source === chosen.value ? uploaded.value : null
})
const canSave = computed(
    () =>
        !props.disabled &&
        chosen.value !== props.current &&
        (chosen.value === '' || chosen.value === CARD || choice.value !== null),
)

async function pick(event: Event) {
    const input = event.target as HTMLInputElement
    const file = input.files?.[0]

    // Иначе повторный выбор того же файла не вызвал бы событие.
    input.value = ''
    const image = file && (await upload(file))
    if (!image || closed) return
    uploaded.value = image
    chosen.value = image.source
    await list.value?.show(image.source)
}

function save() {
    if (!canSave.value) return
    if (chosen.value === CARD) emit('card')
    else emit('choose', choice.value)
    dialog.value?.close()
}

onMounted(() => {
    dialog.value?.showModal()
    void media.loadAll()
})
onBeforeUnmount(() => (closed = true))
</script>
<template>
    <dialog ref="dialog" class="fill-dlg" aria-labelledby="pult-gap-filler" @close="emit('close')">
        <form @submit.prevent="save">
            <h2 id="pult-gap-filler">{{ title }}</h2>
            <p>
                {{ now ? 'Сменится сразу' : 'Только в этом промежутке' }}
            </p>
            <section class="pick">
                <MediaList
                    ref="list"
                    v-model:selection="selection"
                    v-model:view="view"
                    :suits="suits"
                    skip-empty
                    picking
                    label="Файл для заставки"
                    empty-text="Файлов пока нет"
                >
                    <template #first>
                        <div
                            class="li wide"
                            role="option"
                            tabindex="0"
                            :aria-selected="chosen === ''"
                            @click="chosen = ''"
                        >
                            <FrameThumb :source="broadcast.airFiller || broadcast.fillerSource" kind="clip" />
                            <span>
                                <b>Общая</b>
                                <small>{{ broadcast.fillerName }}</small>
                            </span>
                        </div>
                        <div
                            v-if="cardFor"
                            class="li wide"
                            role="option"
                            tabindex="0"
                            :aria-selected="chosen === CARD"
                            @click="chosen = CARD"
                        >
                            <FrameThumb source="" kind="clip" />
                            <span>
                                <b>{{ cardName(cardFor) }}</b>
                                <small>время следующего ролика</small>
                            </span>
                        </div>
                    </template>
                </MediaList>
            </section>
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
    @media (max-width: 480px) {
        .add {
            width: 100%;
        }
    }
}
</style>
