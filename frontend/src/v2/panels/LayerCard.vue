<script setup lang="ts">
import { useEventListener } from '@vueuse/core'
import { nextTick, onBeforeUnmount, watch } from 'vue'

import { useLayers } from '../stores/layers'
import { drag } from '../useDrag'
import LayerEditor from './layer/LayerEditor.vue'
import PicturePicker from './layer/PicturePicker.vue'

/** Карточка слоя рядом с плеером. Пока выбирают картинку, вместо неё список. */
const layers = useLayers()
const before = document.activeElement
/** Слой, на котором стоит элемент или выбрано место для нового. */
let track: number | undefined

watch(
    () => layers.card?.layer ?? layers.picker,
    (place) => {
        if (place && place !== 'replace') track = place.track
    },
    { immediate: true, flush: 'sync' },
)

useEventListener(window, 'keydown', (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
    // Этот Esc закрывает окно поверх пульта или отменяет перетаскивание.
    if (document.querySelector('dialog[open]') || drag.item) return
    event.preventDefault()
    if (layers.picker) layers.closePicker()
    else layers.cancelCard()
})
onBeforeUnmount(() => {
    // Фокус не трогаем, если его увели сами.
    if (!document.activeElement?.closest('.lcard')) return
    void nextTick(() => {
        const [id] = layers.selected.slice(-1)
        const item = document.querySelector<HTMLElement>(`.pult [data-layer="${id}"]`)
        const lane = document.querySelector<HTMLElement>(`.pult [data-track="${track}"]`)
        // Меню, из которого ставили новый элемент, уже закрыто: тогда фокус на элементе или его слое.
        const known = before instanceof HTMLElement && before !== document.body && before.isConnected
        const target = known ? before : (item ?? lane)

        target?.focus({ preventScroll: true })
    })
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
