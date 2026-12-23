<script setup lang="ts">
import { useEventListener } from '@vueuse/core'
import { onBeforeUnmount } from 'vue'

import { useLayers } from '../stores/layers'
import { drag } from '../useDrag'
import LayerEditor from './layer/LayerEditor.vue'
import PicturePicker from './layer/PicturePicker.vue'

/** Карточка слоя рядом с плеером. Пока выбирают картинку, вместо неё список. */
const layers = useLayers()
const before = document.activeElement

useEventListener(window, 'keydown', (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
    // Этот Esc закрывает окно поверх пульта или отменяет перетаскивание.
    if (document.querySelector('dialog[open]') || drag.item) return
    event.preventDefault()
    if (layers.picker) layers.picker = null
    else layers.cancelCard()
})
onBeforeUnmount(() => {
    // Фокус возвращается туда, откуда открыли карточку, если его не увели сами.
    const inside = document.activeElement?.closest('.lcard')
    if (inside && before instanceof HTMLElement && before.isConnected) before.focus({ preventScroll: true })
})
</script>
<template>
    <PicturePicker v-if="layers.picker" />
    <LayerEditor
        v-else-if="layers.card"
        :key="layers.card.layer.id"
        :layer="layers.card.layer"
        :fresh="layers.card.fresh"
    />
</template>
