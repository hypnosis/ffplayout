<script setup lang="ts">
/** Ход загрузки картинки с кнопкой «Остановить», а если не вышло — почему. */
defineProps<{
    /** Файл, который загружается. Пусто — загрузки нет. */
    name: string
    /** Доля от 0 до 1. */
    progress: number
    problem: string
}>()
const emit = defineEmits<{ stop: [] }>()
</script>
<template>
    <p v-if="name" class="upload" role="status">
        <span>Загружаем «{{ name }}»</span>
        <progress :value="progress" aria-label="Ход загрузки" />
        <button type="button" @click="emit('stop')">Остановить</button>
    </p>
    <p v-else-if="problem" class="upload bad" role="alert">{{ problem }}</p>
</template>
<style>
.pult .upload {
    display: flex;
    gap: 8px;
    align-items: center;
    margin: 0;
    overflow-wrap: anywhere;
    span {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    progress {
        flex: 1 1 60px;
        min-width: 60px;
        accent-color: var(--sel);
    }
    button {
        min-height: 32px;
        text-decoration: underline;
        text-underline-offset: 2px;
    }
    &.bad {
        color: #ff9d9d;
    }
}
</style>
