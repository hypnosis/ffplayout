<script setup lang="ts">
import { useHead } from '@unhead/vue'
import { useEventListener, useIntervalFn } from '@vueuse/core'
import { computed, onBeforeUnmount, useTemplateRef, watch } from 'vue'
import { onBeforeRouteLeave, useRouter } from 'vue-router'

import { useAuth } from '@/stores/auth'
import { useConfig } from '@/stores/config'
import { shiftDay } from './format'
import { chooseInterface } from './interfaceChoice'
import MediaPanel from './panels/MediaPanel.vue'
import NextPanel from './panels/NextPanel.vue'
import OutputsPanel from './panels/OutputsPanel.vue'
import ScreenPanel from './panels/ScreenPanel.vue'
import SettingsMenu from './panels/SettingsMenu.vue'
import StatusBar from './panels/StatusBar.vue'
import TimelinePanel from './panels/TimelinePanel.vue'
import TransportPanel from './panels/TransportPanel.vue'
import { useBroadcast } from './stores/broadcast'
import { useMedia } from './stores/media'
import { useOutputs } from './stores/outputs'
import { useSchedule } from './stores/schedule'
import { textOf, usePultUi } from './stores/ui'
import { TEXTS } from './texts'
import { drag } from './useDrag'
import './v2.css'

const REFRESH_MS = 30_000
/** Обычно правка записывается быстрее, и вопрос при уходе не нужен. */
const LEAVE_WAIT_MS = 1500

const auth = useAuth()
const config = useConfig()
const router = useRouter()
const ui = usePultUi()
const broadcast = useBroadcast()
const schedule = useSchedule()
const media = useMedia()
const outputs = useOutputs()
const dialog = useTemplateRef('dialog')

useHead({ title: TEXTS.appTitle })

const channel = computed(() => config.channels[config.i]?.id)
/** Дни, которые видны на экране: сегодня, завтра и те, что рядом на таймлайне. */
const visibleDays = computed(() => {
    const { today } = broadcast

    return today ? [...new Set([today, shiftDay(today, 1), ...schedule.near])] : []
})

watch(
    channel,
    (id) => {
        if (id === undefined) return
        broadcast.connect(id)
        schedule.open(id)
        media.open(id)
        outputs.open(id)
    },
    { immediate: true },
)
watch(
    () => visibleDays.value.join(),
    () => {
        visibleDays.value.forEach((date) => void schedule.load(date))
        void schedule.takeDrafts()
    },
    { immediate: true },
)
watch(
    () => broadcast.online,
    (online) => {
        if (!online) return
        schedule.retrySave()
        refreshDays()
    },
)
watch(
    () => broadcast.running,
    (running) => running !== null && ui.followAir(running),
    { immediate: true },
)
watch(
    () => auth.isLogin,
    (isLogin) => {
        if (!isLogin) void router.push({ name: 'login' })
    },
)
watch(
    () => ui.question,
    (question) => (question ? dialog.value?.showModal() : dialog.value?.close()),
    { flush: 'post' },
)

function refreshDays() {
    if (!broadcast.online || document.hidden) return
    void schedule.takeDrafts()
    visibleDays.value.forEach((date) => void schedule.refresh(date))
}

useIntervalFn(refreshDays, REFRESH_MS)
useEventListener(window, 'focus', refreshDays)
// Файл, брошенный мимо «Медиа», браузер открыл бы вместо пульта.
useEventListener(window, ['dragover', 'drop'], (event: Event) => event.preventDefault())

useEventListener(window, 'beforeunload', (event: BeforeUnloadEvent) => {
    if (schedule.atRisk) event.preventDefault()
})
onBeforeRouteLeave(async () => {
    if (!schedule.atRisk || !auth.isLogin) return true
    await Promise.race([schedule.flush(), new Promise((resolve) => setTimeout(resolve, LEAVE_WAIT_MS))])
    if (!schedule.atRisk) return true
    const leave = await ui.ask({
        title: 'Уйти без сохранения?',
        text: 'Расписание не сохранено.',
        yes: 'Уйти',
        danger: true,
    })

    // Меню запоминает старый интерфейс до перехода, а мы остались в новом.
    if (!leave) chooseInterface('new')
    return leave
})

/** Кнопки вопроса: главная стоит последней, справа. */
const options = computed(() => (ui.question?.options ?? []).map((option, index) => ({ option, index })).reverse())

/** Событие приходит с задержкой: на экране уже может быть следующий вопрос. */
function closed() {
    if (!dialog.value?.open) ui.reply(null)
}

onBeforeUnmount(() => {
    broadcast.disconnect()
    outputs.close()
    ui.reply(null)
})
</script>
<template>
    <div class="pult">
        <h1 class="sr">{{ TEXTS.appTitle }}</h1>
        <div class="wrap">
            <div class="app" :class="{ nolib: !ui.mediaOpen }">
                <div class="bar">
                    <button
                        type="button"
                        class="pbtn"
                        :aria-pressed="ui.mediaOpen"
                        @click="ui.mediaOpen = !ui.mediaOpen"
                    >
                        {{ TEXTS.media }}
                    </button>
                    <SettingsMenu />
                </div>
                <MediaPanel v-show="ui.mediaOpen" />
                <ScreenPanel />
                <div class="side">
                    <TransportPanel />
                    <NextPanel />
                    <OutputsPanel />
                </div>
                <TimelinePanel />
                <StatusBar />
            </div>
        </div>

        <!-- Над таймлайном место будущего клипа рисует сам таймлайн. -->
        <div
            v-if="drag.item && drag.over !== 'timeline'"
            class="ghost"
            :class="{ dir: drag.item.type === 'folder' || (drag.item.type === 'clip' && !drag.item.image) }"
            :style="{
                left: `${drag.x}px`,
                top: `${drag.y}px`,
                backgroundImage: drag.item.type === 'clip' && drag.item.image ? `url('${drag.item.image}')` : undefined,
            }"
        >
            <template v-if="drag.item.type === 'folder'">{{ drag.item.name }}</template>
            <template v-else-if="drag.item.type === 'live' || !drag.item.image">{{ drag.item.clip.name }}</template>
        </div>

        <div class="notes" role="status">
            <div v-for="note in ui.notes" :key="note.id" class="note" :class="{ err: note.error }">{{ note.text }}</div>
        </div>

        <dialog
            ref="dialog"
            aria-labelledby="pult-question"
            :closedby="ui.question?.noCancel ? 'any' : undefined"
            @close="closed"
        >
            <template v-if="ui.question">
                <h2
                    id="pult-question"
                    :tabindex="ui.question.noCancel ? -1 : undefined"
                    :autofocus="ui.question.noCancel"
                >
                    {{ textOf(ui.question.title) }}
                </h2>
                <p v-if="ui.question.text">{{ textOf(ui.question.text) }}</p>
                <div>
                    <button v-if="!ui.question.noCancel" type="button" class="pbtn" @click="ui.reply(null)">
                        {{ TEXTS.cancel }}
                    </button>
                    <button
                        v-for="{ option, index } in options"
                        :key="index"
                        type="button"
                        class="pbtn"
                        :class="index === 0 && (ui.question.danger ? 'red' : 'blue')"
                        @click="ui.reply(index)"
                    >
                        {{ textOf(option) }}
                    </button>
                </div>
            </template>
        </dialog>
    </div>
</template>
