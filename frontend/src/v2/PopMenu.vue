<script setup lang="ts">
import { useEventListener } from '@vueuse/core'
import { onMounted, ref, useTemplateRef } from 'vue'

const GAP = 8

/** Всплывающее меню у места на экране. Кнопки задаёт родитель. */
const props = defineProps<{
    /** Место на экране, рядом с которым открыть меню. */
    anchor: DOMRect
    /** Подпись для диктора. */
    label: string
    /** Открыть под местом, а не над ним. */
    below?: boolean
    /** Кнопка, которая меню открыла: нажатие по ней закрывает сам родитель. */
    trigger?: HTMLElement
}>()
const emit = defineEmits<{ close: [byKey: boolean] }>()

const root = useTemplateRef('root')
const place = ref({ left: '0', top: '0' })

const buttons = () => [...(root.value?.querySelectorAll<HTMLButtonElement>('button:enabled') ?? [])]

/** Встаёт над местом или под ним, а если там не помещается — с другой стороны, и не выходит за окно. */
function settle() {
    const { offsetWidth: width, offsetHeight: height } = root.value!
    const { left, top, bottom } = props.anchor
    const above = top - height - GAP
    const under = bottom + GAP
    const fitsUnder = under + height + GAP <= window.innerHeight
    const goesUnder = props.below ? fitsUnder || above <= GAP : above <= GAP
    const x = Math.max(GAP, Math.min(left, window.innerWidth - width - GAP))
    const y = goesUnder ? Math.min(under, window.innerHeight - height - GAP) : above

    place.value = { left: `${x}px`, top: `${y}px` }
    buttons()[0]?.focus({ preventScroll: true })
}

onMounted(settle)
useEventListener(
    window,
    'pointerdown',
    ({ target }: PointerEvent) => {
        const inside = [root.value, props.trigger].some((element) => element?.contains(target as Node))

        if (!inside) emit('close', false)
    },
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
        <div ref="root" class="pop-menu" role="menu" :aria-label="label" :style="place">
            <slot />
        </div>
    </Teleport>
</template>
<style>
.pult .pop-menu {
    position: fixed;
    z-index: 50;
    width: 236px;
    padding: 6px;
    border: 1px solid #5c5c5c;
    border-radius: 10px;
    background: #3a3a3a;
    box-shadow: 0 10px 30px #000a;
    button {
        display: flex;
        gap: 11px;
        align-items: center;
        width: 100%;
        min-height: 44px;
        padding: 0 10px;
        border-radius: 7px;
    }
    button:hover:enabled,
    button:focus-visible {
        background: #1f66c1;
    }
    button:disabled {
        opacity: 0.35;
    }
    .danger {
        color: #ff9a9a;
    }
    .danger:hover:enabled,
    .danger:focus-visible {
        background: #b3202c;
        color: var(--ink);
    }
    svg {
        flex: none;
        width: 22px;
        height: 22px;
        fill: currentColor;
    }
}
</style>
