<script setup lang="ts">
import { computed, nextTick, onMounted, ref, useTemplateRef } from 'vue'

import { withPlate } from '../../layerPicture'
import {
    type Layer,
    LAYER_COLORS,
    type LayerKind,
    type LayerLine,
    type LayerLook,
    layerTitle,
    MAX_TEXT_LENGTH,
    plateOf,
    PLATES,
    SHAPES,
    withKind,
    withShape,
} from '../../layers'
import PultIcon from '../../PultIcon.vue'
import RemoveButton from '../../RemoveButton.vue'
import { useLayers } from '../../stores/layers'
import { TEXTS } from '../../texts'
import LayerFrame from './LayerFrame.vue'
import LineEnds from './LineEnds.vue'
import ShapeButtons from './ShapeButtons.vue'
import { isLine, LINE_ENDS, type LineEnd } from './placement'

const KINDS: { kind: LayerKind; name: string }[] = [
    { kind: 'graphic', name: 'Графика' },
    { kind: 'text', name: 'Текст' },
    { kind: 'shape', name: 'Фигура' },
]

/** Настройка одного слоя: тип, место на кадре, вид. */
const props = defineProps<{
    layer: Layer
    /** Слой только что поставили: его текст сразу печатают поверх. */
    fresh: boolean
}>()

const layers = useLayers()
const root = useTemplateRef('root')
const field = useTemplateRef('field')
const end = ref<LineEnd>('end')

const look = computed(() => props.layer.look)
const line = computed(() => (isLine(look.value) ? look.value.line : null))
const endTitle = computed(() => LINE_ENDS.find(({ name }) => name === end.value)!.title)
const tip = computed({
    get: () => line.value![end.value],
    set: (kind) => editLine({ [end.value]: kind }),
})

const shape = computed({
    get: () => look.value.shape ?? 'rect',
    set: (kind) => kind !== look.value.shape && layers.editCard(withShape(look.value, kind)),
})
const plate = computed({
    get: () => plateOf(look.value),
    set: (kind) => kind !== plateOf(look.value) && layers.editCard(withPlate(look.value, kind, layers.canvas)),
})

const edit = (change: Partial<LayerLook>) => layers.editCard({ ...look.value, ...change })
const editLine = (change: Partial<LayerLine>) => line.value && edit({ line: { ...line.value, ...change } })
const valueOf = (event: Event) => (event.target as HTMLInputElement).value

async function setKind(kind: LayerKind) {
    if (kind === look.value.kind) return
    const { picture } = look.value
    if (kind === 'graphic' && (!picture || picture.path === layers.card?.gone)) {
        layers.picker = 'replace'
        return
    }
    layers.editCard(withKind(look.value, kind))
    if (kind !== 'text') return
    await nextTick()
    field.value?.select()
}

onMounted(() => {
    root.value!.scrollIntoView({ block: 'nearest' })
    if (props.fresh && field.value) {
        field.value.focus({ preventScroll: true })
        field.value.select()
    } else root.value!.focus({ preventScroll: true })
})
</script>
<template>
    <form ref="root" class="lcard" role="dialog" aria-label="Элемент" tabindex="-1" @submit.prevent="layers.saveCard()">
        <div class="kinds" role="group" aria-label="Тип">
            <button
                v-for="{ kind, name } in KINDS"
                :key="kind"
                type="button"
                :aria-pressed="look.kind === kind"
                @click="setKind(kind)"
            >
                <PultIcon :name="kind" />{{ name }}
            </button>
        </div>

        <LayerFrame v-model:end="end" :layer="layer" />
        <p v-if="layers.errors[layer.id]" class="bad" role="status">{{ layers.errors[layer.id] }}</p>

        <template v-if="look.kind === 'text'">
            <input
                ref="field"
                type="text"
                class="words"
                aria-label="Текст"
                autocomplete="off"
                :maxlength="MAX_TEXT_LENGTH"
                :value="look.text"
                @input="edit({ text: valueOf($event) })"
            />
            <ShapeButtons v-model="plate" label="Фигура под текстом" :shapes="PLATES" />
        </template>
        <div v-else-if="look.kind === 'graphic'" class="row">
            <b class="file" :title="look.picture?.name">{{ look.picture?.name }}</b>
            <button type="button" class="pbtn" @click="layers.picker = 'replace'">Заменить</button>
        </div>
        <template v-else>
            <ShapeButtons v-model="shape" label="Фигура" :shapes="SHAPES" />
            <div v-if="line" class="row">
                <b class="end">{{ endTitle }}</b>
                <LineEnds v-model="tip" :end="end" />
                <input
                    type="range"
                    min="0.6"
                    max="6"
                    step="0.2"
                    aria-label="Толщина"
                    title="Толщина"
                    :value="line.width"
                    @input="editLine({ width: Number(valueOf($event)) })"
                />
            </div>
        </template>

        <div class="row last">
            <div v-if="look.kind !== 'graphic'" class="colors" role="group" aria-label="Цвет">
                <button
                    v-for="{ value, name } in LAYER_COLORS"
                    :key="value"
                    type="button"
                    :aria-label="name"
                    :title="name"
                    :aria-pressed="look.color === value"
                    @click="edit({ color: value })"
                >
                    <i :style="{ background: value }" />
                </button>
            </div>
            <RemoveButton class="bin" :name="layerTitle(look)" @click="layers.remove([layer.id])" />
            <div class="done">
                <button type="button" class="pbtn" @click="layers.cancelCard()">{{ TEXTS.cancel }}</button>
                <button type="submit" class="pbtn blue">Готово</button>
            </div>
        </div>
    </form>
</template>
