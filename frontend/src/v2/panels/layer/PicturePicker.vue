<script setup lang="ts">
import { onClickOutside } from '@vueuse/core'
import { computed, onMounted, useTemplateRef } from 'vue'

import { baseName, IMAGE_TYPES, isPicture } from '../../media'
import { useBroadcast } from '../../stores/broadcast'
import { useLayers } from '../../stores/layers'
import { useMedia } from '../../stores/media'
import { TEXTS } from '../../texts'
import { useImageUpload } from '../../useImageUpload'
import MediaList from '../media/MediaList.vue'

/** Картинки из «Медиа» для слоя. Новую можно загрузить здесь же. */
const layers = useLayers()
const media = useMedia()
const broadcast = useBroadcast()
const root = useTemplateRef('root')
const input = useTemplateRef('input')
const { name, progress, problem, uploading, upload, cancel } = useImageUpload({
    format: 'png',
    wrongType: 'Подходят только PNG, JPG и WebP',
})

const uploadHint = computed(() => {
    if (!broadcast.online) return `${TEXTS.disconnected}, новую картинку не загрузить`
    return media.rights?.upload === false ? TEXTS.noRights : ''
})

const close = () => (layers.picker = null)

async function pick(event: Event) {
    const field = event.target as HTMLInputElement
    const file = field.files?.[0]

    // Иначе тот же файл нельзя было бы выбрать второй раз.
    field.value = ''
    const image = file && (await upload(file))
    if (image) layers.pickPicture({ path: image.source, name: baseName(image.source) })
}

// Нажатие мимо закрывает список, но не обрывает загрузку.
onClickOutside(root, () => !uploading.value && close())
onMounted(() => {
    void media.loadAll()
    root.value!.scrollIntoView({ block: 'nearest' })
    // На телефоне поле в фокусе сразу открыло бы клавиатуру поверх списка.
    if (matchMedia('(hover: hover)').matches) {
        root.value!.querySelector<HTMLElement>('.lq')?.focus({ preventScroll: true })
    } else root.value!.focus({ preventScroll: true })
})
</script>
<template>
    <div ref="root" class="lcard" role="dialog" aria-labelledby="pult-pictures" tabindex="-1">
        <div class="head">
            <h2 id="pult-pictures">Картинки</h2>
            <button
                type="button"
                class="pbtn"
                :disabled="uploading || uploadHint !== ''"
                :title="uploadHint || undefined"
                @click="input?.click()"
            >
                Загрузить
            </button>
            <button type="button" class="pbtn" @click="close">{{ TEXTS.cancel }}</button>
        </div>
        <p v-if="uploading" class="up" role="status">
            <span>Загружаем «{{ name }}»</span>
            <progress :value="progress" aria-label="Ход загрузки" />
            <button type="button" class="again" @click="cancel">Остановить</button>
        </p>
        <p v-else-if="problem" class="bad" role="alert">{{ problem }}</p>
        <p v-else-if="uploadHint" class="stub" role="status">{{ uploadHint }}</p>
        <section class="pick">
            <MediaList
                :suits="isPicture"
                skip-empty
                picking
                label="Картинки"
                empty-text="Картинок пока нет"
                @pick="(file) => layers.pickPicture({ path: file.path, name: file.fileName })"
            />
        </section>
        <input ref="input" type="file" hidden :accept="IMAGE_TYPES.join()" @change="pick" />
    </div>
</template>
