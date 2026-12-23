<script setup lang="ts">
import { useHead } from '@unhead/vue'
import { useEventListener, useIntervalFn } from '@vueuse/core'
import { computed, onBeforeUnmount, useTemplateRef, watch } from 'vue'
import { onBeforeRouteLeave, useRouter } from 'vue-router'

import { useAuth } from '@/stores/auth'
import { useConfig } from '@/stores/config'
import { guardChannel } from './channelGuard'
import { shiftDay } from './format'
import { chooseInterface } from './interfaceChoice'
import LayerCard from './panels/LayerCard.vue'
import MediaPanel from './panels/MediaPanel.vue'
import NextPanel from './panels/NextPanel.vue'
import OutputsPanel from './panels/OutputsPanel.vue'
import ScreenPanel from './panels/ScreenPanel.vue'
import SettingsMenu from './panels/SettingsMenu.vue'
import StatusBar from './panels/StatusBar.vue'
import TimelinePanel from './panels/TimelinePanel.vue'
import TransportPanel from './panels/TransportPanel.vue'
import { useBroadcast } from './stores/broadcast'
import { useLayers } from './stores/layers'
import { useMedia } from './stores/media'
import { useOutputs } from './stores/outputs'
import { useSchedule } from './stores/schedule'
import { type NoteAction, optionsOf, textOf, usePultUi } from './stores/ui'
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
const layers = useLayers()
const media = useMedia()
const outputs = useOutputs()
const dialog = useTemplateRef('dialog')

useHead({ title: TEXTS.appTitle })
guardChannel(schedule.keepChannel)

const channel = computed(() => config.channels[config.i]?.id)
/** Дни, которые видны на экране: сегодня, завтра и те, что рядом на таймлайне. */
const visibleDays = computed(() => {
    const { today } = broadcast
    const { near, lastDate } = schedule
    // Ролик последней ночи уходит в день, которого на ленте уже нет.
    const beyond = near.includes(lastDate) ? [shiftDay(lastDate, 1)] : []

    return today ? [...new Set([shiftDay(today, -1), today, shiftDay(today, 1), ...near, ...beyond])] : []
})

watch(
    channel,
    (id) => {
        if (id === undefined) return
        broadcast.connect(id)
        schedule.open(id)
        layers.open(id)
        media.open(id)
        outputs.open(id)
    },
    { immediate: true },
)
watch(
    () => [visibleDays.value.join(), config.playoutConfigChannel],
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
        layers.retrySave()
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
    (question) => {
        if (!question) return dialog.value?.close()
        if (!dialog.value?.open) dialog.value?.showModal()
        // Окно могло остаться от прошлого вопроса вместе с фокусом.
        dialog.value?.querySelector<HTMLElement>('[autofocus]')?.focus()
    },
    { flush: 'post' },
)

function refreshDays() {
    if (!broadcast.online || document.hidden) return
    void schedule.takeDrafts()
    visibleDays.value.forEach((date) => void schedule.refresh(date))
    void layers.refresh()
}

useIntervalFn(refreshDays, REFRESH_MS)
useEventListener(window, 'focus', refreshDays)
// Файл, брошенный мимо «Медиа», браузер открыл бы вместо пульта.
useEventListener(window, ['dragover', 'drop'], (event: Event) => event.preventDefault())

const atRisk = computed(() => schedule.atRisk || layers.atRisk)
const lossText = computed(() => {
    if (!layers.atRisk) return 'Расписание не сохранено.'
    return schedule.atRisk ? 'Расписание и элементы не сохранены.' : 'Элементы не сохранены.'
})

useEventListener(window, 'beforeunload', (event: BeforeUnloadEvent) => {
    if (atRisk.value) event.preventDefault()
})
onBeforeRouteLeave(async () => {
    if (!atRisk.value || !auth.isLogin) return true
    const saved = Promise.all([schedule.flush(), layers.flush()])
    await Promise.race([saved, new Promise((resolve) => setTimeout(resolve, LEAVE_WAIT_MS))])
    if (!atRisk.value) return true
    const leave = await ui.ask({
        title: 'Уйти без сохранения?',
        text: lossText.value,
        yes: 'Уйти',
        danger: true,
    })

    // Меню запоминает старый интерфейс до перехода, а мы остались в новом.
    if (!leave) chooseInterface('new')
    return leave
})

/** Кнопки вопроса: главная стоит последней, справа. */
const options = computed(() =>
    ui.question
        ? optionsOf(ui.question)
              .map((option, index) => ({ option, index }))
              .reverse()
        : [],
)
const questionText = computed(() => ui.question?.text && textOf(ui.question.text))

/** Событие приходит с задержкой: на экране уже может быть следующий вопрос. */
function closed() {
    if (!dialog.value?.open) ui.reply(null)
}

function press(action: NoteAction) {
    ui.withdraw()
    action.run()
}
/** Мышь ушла, но в плашке остался фокус, или наоборот: она ещё нужна. */
function leaveOffer({ currentTarget }: Event) {
    if (!(currentTarget as HTMLElement).matches(':hover, :focus-within')) ui.resumeOffer()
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
                <LayerCard v-if="layers.card || layers.picker" />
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
            <template v-for="note in ui.notes" :key="note.id">
                <div
                    v-if="note.action"
                    class="ts"
                    @pointerenter="ui.holdOffer()"
                    @pointerleave="leaveOffer"
                    @focusin="ui.holdOffer()"
                    @focusout="leaveOffer"
                >
                    <span>{{ note.text }}</span>
                    <button type="button" @click="press(note.action)">{{ note.action.label }}</button>
                </div>
                <div v-else class="note" :class="{ err: note.error }">{{ note.text }}</div>
            </template>
        </div>

        <dialog
            ref="dialog"
            class="dq"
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
                <p v-if="questionText" aria-live="polite">{{ questionText }}</p>
                <div>
                    <button v-if="!ui.question.noCancel" type="button" class="pbtn" autofocus @click="ui.reply(null)">
                        {{ textOf(ui.question.cancel ?? TEXTS.cancel) }}
                    </button>
                    <button
                        v-for="{ option, index } in options"
                        :key="index"
                        type="button"
                        class="pbtn"
                        :class="index === 0 && (ui.question.danger ? 'red' : 'blue')"
                        :disabled="ui.question.waiting?.()"
                        @click="ui.reply(index)"
                    >
                        {{ textOf(option) }}
                    </button>
                </div>
            </template>
        </dialog>
    </div>
</template>
