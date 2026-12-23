<script setup lang="ts" generic="T extends string">
import type { IconName } from '../../icons'
import PultIcon from '../../PultIcon.vue'

/** Ряд кнопок с фигурами, выбрана одна. */
defineProps<{ label: string; shapes: readonly { kind: T; name: string; icon: IconName }[] }>()
const chosen = defineModel<T>({ required: true })
</script>
<template>
    <div class="row shapes" role="group" :aria-label="label">
        <button
            v-for="{ kind, name, icon } in shapes"
            :key="kind"
            type="button"
            :aria-label="name"
            :title="name"
            :aria-pressed="chosen === kind"
            @click="chosen = kind"
        >
            <PultIcon :name="icon" />
        </button>
    </div>
</template>
