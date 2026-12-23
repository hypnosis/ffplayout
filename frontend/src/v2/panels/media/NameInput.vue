<script setup lang="ts">
import { onMounted, useTemplateRef } from 'vue'

const props = defineProps<{ name: string; label: string }>()
/** Новое имя, `null` — оставить прежнее. */
const emit = defineEmits<{ done: [name: string | null] }>()

const input = useTemplateRef('input')
let finished = false

/** Enter и клик мимо сохраняют, Esc возвращает прежнее имя. */
function finish(save: boolean) {
    // Поле исчезает вместе с фокусом, и браузер присылает ещё один blur.
    if (finished) return
    finished = true
    const name = input.value?.value.trim() ?? ''

    emit('done', save && name && name !== props.name ? name : null)
}

function onKeydown(event: KeyboardEvent) {
    event.stopPropagation()
    // Enter во время набора иероглифов подтверждает слово, а не имя.
    if (event.key === 'Enter' && !event.isComposing) finish(true)
    if (event.key === 'Escape') finish(false)
}

onMounted(() => {
    input.value?.focus()
    input.value?.select()
    input.value?.scrollIntoView({ block: 'nearest' })
})
</script>
<template>
    <input
        ref="input"
        :value="name"
        :aria-label="label"
        autocomplete="off"
        spellcheck="false"
        @click.stop
        @keydown="onKeydown"
        @blur="finish(true)"
    />
</template>
