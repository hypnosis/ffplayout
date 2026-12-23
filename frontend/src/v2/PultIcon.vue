<script setup lang="ts">
import { ICONS, type IconName } from './icons'

defineProps<{ name: IconName }>()
</script>
<template>
    <svg viewBox="0 0 256 256" aria-hidden="true"><path :d="ICONS[name]" /></svg>
</template>
