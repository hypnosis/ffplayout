<script setup lang="ts">
import { computed, onMounted, ref, useTemplateRef } from 'vue'

import { isClip } from '../media'
import { useBroadcast } from '../stores/broadcast'
import { type MediaSelection, useMedia } from '../stores/media'
import { usePultUi } from '../stores/ui'
import { TEXTS } from '../texts'
import { askRestart } from './askRestart'
import MediaList from './media/MediaList.vue'

const broadcast = useBroadcast()
const media = useMedia()
const ui = usePultUi()
const dialog = useTemplateRef('dialog')
const chosen = ref<MediaSelection | null>({ type: 'file', path: broadcast.fillerSource })
const view = ref<'folders' | 'all'>('all')
const saving = ref(false)

const canSave = computed(
    () =>
        !saving.value &&
        broadcast.online &&
        broadcast.canControl &&
        media.allFiles.some((file) => file.path === chosen.value?.path),
)

async function save() {
    if (!canSave.value || !chosen.value) return
    saving.value = true
    // Прежний выбор тоже отправляем: он мог так и не попасть в эфир.
    const needsRestart = await broadcast.setFiller(chosen.value.path)
    saving.value = false
    if (needsRestart === null) return
    dialog.value?.close()
    if (!needsRestart || !broadcast.running) return ui.say('Заставка сохранена')
    if (!(await askRestart())) ui.say('Заставка сменится после перезапуска эфира')
}

onMounted(() => {
    dialog.value?.showModal()
    void media.loadAll()
})
</script>
<template>
    <dialog ref="dialog" class="fill-dlg" aria-labelledby="pult-filler" @close="broadcast.fillerPicker = null">
        <form @submit.prevent="save">
            <h2 id="pult-filler">{{ TEXTS.filler }}</h2>
            <p>
                {{
                    broadcast.fillerPicker === 'needed'
                        ? 'Без заставки эфир не запустится.'
                        : 'Идёт в промежутках между роликами.'
                }}
            </p>
            <section class="pick" :inert="saving">
                <MediaList
                    v-model:selection="chosen"
                    v-model:view="view"
                    :suits="isClip"
                    skip-empty
                    picking
                    label="Ролик для заставки"
                    empty-text="Роликов пока нет. Загрузите видео в «Медиа»."
                />
            </section>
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
