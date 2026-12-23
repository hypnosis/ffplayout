<script setup lang="ts">
import { useElementVisibility } from '@vueuse/core'
import { computed, useTemplateRef } from 'vue'

import type { ClipKind } from '../types'
import { useFrame } from '../useFrame'

/** Маленький кадр ролика. Берёт его, только когда виден на экране. */
const props = defineProps<{ source: string; kind: ClipKind }>()

const root = useTemplateRef('root')
const visible = useElementVisibility(root)
const image = useFrame(() => (visible.value ? props.source : ''))
const style = computed(() => (image.value ? { backgroundImage: `url('${image.value}')` } : undefined))
</script>
<template>
    <span ref="root" class="th" :class="{ live: kind === 'live', fill: kind === 'filler' }" :style="style" />
</template>
