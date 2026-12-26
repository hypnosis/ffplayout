<script setup lang="ts">
import { type LayerLook, shapeLook, textLook } from '../layers'
import PopMenu from '../PopMenu.vue'
import PultIcon from '../PultIcon.vue'

/** Что поставить на выбранное место: графика, текст или фигура. */
defineProps<{
    /** Место на экране, рядом с которым открыть меню. */
    anchor: DOMRect
}>()
/** `choose` без вида — графика: картинку выбирают в карточке. */
const emit = defineEmits<{ choose: [look: LayerLook | null]; close: [byKey: boolean] }>()
</script>
<template>
    <PopMenu :anchor="anchor" label="Что поставить" @close="emit('close', $event)">
        <button type="button" role="menuitem" @click="emit('choose', null)"><PultIcon name="graphic" />Графика</button>
        <button type="button" role="menuitem" @click="emit('choose', textLook())"><PultIcon name="text" />Текст</button>
        <button type="button" role="menuitem" @click="emit('choose', shapeLook('rect'))">
            <PultIcon name="shape" />Фигура
        </button>
    </PopMenu>
</template>
