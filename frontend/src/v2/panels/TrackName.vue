<script setup lang="ts">
import { nextTick, ref, useTemplateRef } from 'vue'

import { MAX_NAME_LENGTH } from '../layers'
import { useLayers } from '../stores/layers'
import NameInput from './media/NameInput.vue'

/** Название слоя или «Эфира»: нажали — правят на месте. */
defineProps<{ name: string }>()
const emit = defineEmits<{ rename: [name: string] }>()

const layers = useLayers()
const button = useTemplateRef('button')
const editing = ref(false)

function edit() {
    if (layers.checkEdit()) editing.value = true
}

async function finish(name: string | null) {
    // После Ввода и Esc фокус ещё в поле, после ухода из него — уже там, куда нажали.
    const byKey = document.activeElement?.matches('.rename')

    editing.value = false
    if (name) emit('rename', name)
    await nextTick()
    if (byKey) button.value?.focus({ preventScroll: true })
}
</script>
<template>
    <!-- Без prevent тот же Ввод нажал бы на название и снова открыл правку. -->
    <NameInput
        v-if="editing"
        class="rename"
        :name="name"
        label="Название слоя"
        :maxlength="MAX_NAME_LENGTH"
        @keydown.enter.prevent
        @done="finish"
    />
    <button
        v-else
        ref="button"
        type="button"
        class="name"
        :title="layers.editHint ? `${name}. ${layers.editHint}` : name"
        @click="edit"
    >
        {{ name }}
    </button>
</template>
