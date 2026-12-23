<script setup lang="ts">
import { useEventListener } from '@vueuse/core'
import { nextTick, onMounted, ref, useTemplateRef } from 'vue'

import { type LayerLook, shapeLook, SHAPES, textLook } from '../layers'
import PultIcon from '../PultIcon.vue'

const GAP = 8

/** Что поставить на выбранное место: графика, текст или фигура. */
const props = defineProps<{
    /** Место на экране, рядом с которым открыть меню. */
    anchor: DOMRect
}>()
/** `choose` без вида — графика: картинку выбирают в карточке. */
const emit = defineEmits<{ choose: [look: LayerLook | null]; close: [byKey: boolean] }>()

const root = useTemplateRef('root')
const shapes = ref(false)
const place = ref({ left: '0', top: '0' })

const buttons = () => [...(root.value?.querySelectorAll('button') ?? [])]

/** Встаёт над местом, а если там не помещается — под ним, и не выходит за окно. */
function settle() {
    const { offsetWidth: width, offsetHeight: height } = root.value!
    const { left, top, bottom } = props.anchor
    const above = top - height - GAP
    const x = Math.max(GAP, Math.min(left, window.innerWidth - width - GAP))
    const y = above > GAP ? above : Math.min(bottom + GAP, window.innerHeight - height - GAP)

    place.value = { left: `${x}px`, top: `${y}px` }
    buttons()[0]?.focus({ preventScroll: true })
}

async function openShapes() {
    shapes.value = true
    await nextTick()
    settle()
}

onMounted(settle)
useEventListener(
    window,
    'pointerdown',
    (event: PointerEvent) => !root.value?.contains(event.target as Node) && emit('close', false),
    { capture: true },
)
useEventListener(window, ['scroll', 'resize'], () => emit('close', false), { capture: true })
// Раньше остальных: этот Esc закрывает только меню.
useEventListener(
    window,
    'keydown',
    (event: KeyboardEvent) => {
        const { key } = event

        if (key === 'Escape') emit('close', true)
        else if (key === 'ArrowDown' || key === 'ArrowUp') {
            const list = buttons()
            const index = list.indexOf(document.activeElement as HTMLButtonElement)

            list[(index + (key === 'ArrowDown' ? 1 : -1) + list.length) % list.length]?.focus()
        } else return
        event.preventDefault()
        event.stopPropagation()
    },
    { capture: true },
)
</script>
<template>
    <!-- Внутри пульта меню считало бы место от его рамки, а не от окна. -->
    <Teleport to=".pult">
        <div ref="root" class="layer-menu" role="menu" aria-label="Что поставить" :style="place">
            <template v-if="shapes">
                <button
                    v-for="{ kind, name } in SHAPES"
                    :key="kind"
                    type="button"
                    role="menuitem"
                    @click="emit('choose', shapeLook(kind))"
                >
                    <PultIcon :name="kind" />{{ name }}
                </button>
            </template>
            <template v-else>
                <button type="button" role="menuitem" @click="emit('choose', null)">
                    <PultIcon name="graphic" />Графика
                </button>
                <button type="button" role="menuitem" @click="emit('choose', textLook())">
                    <PultIcon name="text" />Текст
                </button>
                <button type="button" role="menuitem" aria-haspopup="menu" @click="openShapes">
                    <PultIcon name="shape" />Фигура<PultIcon class="more" name="caretRight" />
                </button>
            </template>
        </div>
    </Teleport>
</template>
