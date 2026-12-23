<script setup lang="ts">
import PultIcon from './PultIcon.vue'
import { TEXTS } from './texts'

/** Кнопка удаления. Место и размер задаёт родитель классом, слово вместо урны — содержимым. */
defineProps<{
    /** Что удаляем: для подписи, которую читает диктор. */
    name?: string
    /** Подсказка, например почему удалить нельзя. */
    hint?: string
    disabled?: boolean
}>()
</script>
<template>
    <button
        type="button"
        :aria-label="name ? `${TEXTS.remove} «${name}»` : TEXTS.remove"
        :title="hint ?? TEXTS.remove"
        :disabled="disabled"
    >
        <slot><PultIcon name="trash" /></slot>
    </button>
</template>
