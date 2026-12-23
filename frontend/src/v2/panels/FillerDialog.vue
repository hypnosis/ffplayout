<script setup lang="ts">
import { computed, nextTick, onMounted, ref, useTemplateRef } from 'vue'

import { lengthText } from '../format'
import { useBroadcast } from '../stores/broadcast'
import { useMedia } from '../stores/media'
import { usePultUi } from '../stores/ui'
import { TEXTS } from '../texts'
import { askRestart } from './askRestart'
import FrameThumb from './FrameThumb.vue'

/** До стольких файлов список виден почти целиком, и поиск не нужен. */
const SEARCH_FROM = 10

const broadcast = useBroadcast()
const media = useMedia()
const ui = usePultUi()
const dialog = useTemplateRef('dialog')
const list = useTemplateRef('list')
const chosen = ref(broadcast.fillerSource)
const search = ref('')
const loading = ref(true)
const saving = ref(false)

const files = computed(() => {
    const text = search.value.trim().toLowerCase()

    return text ? media.allFiles.filter((file) => file.path.toLowerCase().includes(text)) : media.allFiles
})
const error = computed(() => Object.values(media.errors)[0] ?? '')
const canSave = computed(
    () =>
        !saving.value &&
        broadcast.online &&
        broadcast.canControl &&
        media.allFiles.some((file) => file.path === chosen.value),
)

async function load() {
    loading.value = true
    await media.loadAll()
    loading.value = false
    await nextTick()
    list.value?.querySelector('input:checked')?.scrollIntoView({ block: 'nearest' })
}

async function save() {
    if (!canSave.value) return
    saving.value = true
    // Прежний выбор тоже отправляем: он мог так и не попасть в эфир.
    const needsRestart = await broadcast.setFiller(chosen.value)
    saving.value = false
    if (needsRestart === null) return
    dialog.value?.close()
    if (!needsRestart || !broadcast.running) return ui.say('Заставка сохранена')
    if (!(await askRestart())) ui.say('Заставка сменится после перезапуска эфира')
}

onMounted(() => {
    dialog.value?.showModal()
    void load()
})
</script>
<template>
    <dialog ref="dialog" class="fill-dlg" aria-labelledby="pult-filler" @close="broadcast.fillerPicker = null">
        <form @submit.prevent="save">
            <h2 id="pult-filler">{{ TEXTS.filler }}</h2>
            <p>
                {{
                    broadcast.fillerPicker === 'needed'
                        ? 'Эфир не запустится без заставки. Выберите ролик, который пойдёт в промежутках.'
                        : 'Идёт в промежутках между роликами.'
                }}
            </p>
            <input
                v-if="media.allFiles.length > SEARCH_FROM"
                v-model="search"
                type="search"
                placeholder="Найти ролик"
                aria-label="Найти ролик"
            />
            <fieldset ref="list" :disabled="saving">
                <legend class="sr">Ролик для заставки</legend>
                <label v-for="file in files" :key="file.path" class="fl">
                    <input v-model="chosen" type="radio" name="filler" :value="file.path" />
                    <FrameThumb :source="file.path" kind="clip" />
                    <span>
                        <b :title="file.name">{{ file.name }}</b>
                        <small :title="file.folder">{{
                            [lengthText(file.duration), file.folder].filter(Boolean).join(', ')
                        }}</small>
                    </span>
                </label>
                <p v-if="loading">Загрузка…</p>
                <p v-else-if="error">
                    Не все папки открылись: {{ error }}
                    <button type="button" class="again" @click="load">{{ TEXTS.retry }}</button>
                </p>
                <p v-else-if="!files.length">
                    {{ search ? 'Ничего не нашлось' : 'Роликов пока нет. Загрузите видео в «Медиа».' }}
                </p>
            </fieldset>
            <div>
                <button type="button" class="pbtn" @click="dialog?.close()">{{ TEXTS.cancel }}</button>
                <button type="submit" class="pbtn blue" :disabled="!canSave">
                    {{ saving ? 'Сохраняем…' : 'Выбрать' }}
                </button>
            </div>
        </form>
    </dialog>
</template>
<style>
.pult .fill-dlg {
    form > p {
        margin: 0 0 12px;
    }
    input[type='search'] {
        margin-bottom: 10px;
    }
    fieldset {
        margin: 0 -8px 0 0;
        padding: 0 8px 0 0;
        border: 0;
        max-height: min(360px, 50vh);
        overflow-y: auto;
        scrollbar-width: thin;
        scrollbar-color: #666 transparent;
    }
    .fl {
        position: relative;
        display: grid;
        grid-template-columns: 72px 1fr;
        gap: 12px;
        align-items: center;
        margin: 0 0 2px;
        padding: 6px;
        border-radius: 6px;
        cursor: pointer;
    }
    .fl:hover {
        background: var(--up);
    }
    .fl:has(input:checked) {
        background: #505050;
    }
    .fl:has(input:focus-visible) {
        outline: 2px solid var(--sel);
        outline-offset: -2px;
    }
    .fl input {
        position: absolute;
        inset: 0;
        min-height: 0;
        margin: 0;
        opacity: 0;
        cursor: pointer;
    }
    .fl .th {
        aspect-ratio: 16/9;
        border-radius: 3px;
        background-color: #1a1a1a;
    }
    .fl b,
    .fl small {
        display: block;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    .fl b {
        font-weight: 500;
    }
    .fl small {
        font-size: 13px;
        color: var(--muted);
    }
    .again {
        color: var(--ink);
        text-decoration: underline;
        text-underline-offset: 2px;
    }
}
@media (pointer: coarse), (max-width: 760px) {
    .pult .fill-dlg .pbtn {
        min-height: 44px;
    }
}
</style>
