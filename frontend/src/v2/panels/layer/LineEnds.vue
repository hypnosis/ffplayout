<script setup lang="ts">
import type { LineTip } from '../../layers'
import type { LineEnd } from './placement'

/** Три кнопки: чем кончается линия с этой стороны. */
defineProps<{ end: LineEnd }>()
const tip = defineModel<LineTip>({ required: true })

/** `from` — откуда начинается сама линия, рисунок повёрнут началом влево. */
const TIPS: { kind: LineTip; name: string; from: number }[] = [
    { kind: 'none', name: 'Без наконечника', from: 3 },
    { kind: 'arrow', name: 'Стрелка', from: 8 },
    { kind: 'dot', name: 'Шарик', from: 8 },
]
</script>
<template>
    <span class="tips" role="group" :aria-label="end === 'start' ? 'Начало линии' : 'Конец линии'">
        <button
            v-for="{ kind, name, from } in TIPS"
            :key="kind"
            type="button"
            :aria-label="name"
            :title="name"
            :aria-pressed="tip === kind"
            @click="tip = kind"
        >
            <svg viewBox="0 0 24 24" :class="{ flip: end === 'end' }" aria-hidden="true">
                <path class="stem" :d="`M${from} 12H22`" />
                <path v-if="kind === 'arrow'" d="M1 12 10 6.5v11z" />
                <circle v-else-if="kind === 'dot'" cx="6" cy="12" r="4.5" />
            </svg>
        </button>
    </span>
</template>
