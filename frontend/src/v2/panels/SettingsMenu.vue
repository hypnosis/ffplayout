<script setup lang="ts">
import { onClickOutside, onKeyStroke } from '@vueuse/core'
import { ref, useTemplateRef } from 'vue'
import { useRouter } from 'vue-router'

import { chooseInterface } from '../interfaceChoice'
import PultIcon from '../PultIcon.vue'
import { useBroadcast } from '../stores/broadcast'
import { TEXTS } from '../texts'
import FillerDialog from './FillerDialog.vue'

const LINKS = [
    { label: 'Качество эфира', path: '/configure/outputs' },
    { label: 'Логотип и титры', path: '/graphics/logo' },
    { label: 'Журнал', path: '/logging' },
    { label: 'Пользователи', path: '/configure/user' },
]

const router = useRouter()
const broadcast = useBroadcast()
const open = ref(false)
const root = useTemplateRef('root')
const gear = useTemplateRef('gear')

function go(path: string) {
    open.value = false
    void router.push({ path, query: { channel: broadcast.channel } })
}

function pickFiller() {
    open.value = false
    broadcast.fillerPicker = 'settings'
}

function openOldInterface() {
    chooseInterface('old')
    go('/')
}

onClickOutside(root, () => (open.value = false))
onKeyStroke('Escape', () => {
    if (!open.value) return
    open.value = false
    gear.value?.focus()
})
</script>
<template>
    <div ref="root" class="gear">
        <button
            ref="gear"
            type="button"
            class="ic"
            aria-label="Настройки"
            title="Настройки"
            :aria-expanded="open"
            @click="open = !open"
        >
            <PultIcon name="gear" />
        </button>
        <div v-if="open" class="pmenu">
            <button
                type="button"
                :disabled="!broadcast.canControl"
                :title="broadcast.canControl ? undefined : TEXTS.noRights"
                @click="pickFiller"
            >
                {{ TEXTS.filler }}
            </button>
            <button v-for="link in LINKS" :key="link.path" type="button" @click="go(link.path)">
                {{ link.label }}
            </button>
            <hr />
            <button type="button" @click="openOldInterface">Старый интерфейс</button>
        </div>
        <FillerDialog v-if="broadcast.fillerPicker" />
    </div>
</template>
<style>
@media (pointer: coarse), (max-width: 760px) {
    .pult .gear .ic {
        width: 40px;
        height: 40px;
        margin: -2px 0;
    }
    .pult .pmenu button {
        min-height: 44px;
    }
}
</style>
