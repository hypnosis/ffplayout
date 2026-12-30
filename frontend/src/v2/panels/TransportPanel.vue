<script setup lang="ts">
import { computed, nextTick, ref, useTemplateRef, watch } from 'vue'

import PultIcon from '../PultIcon.vue'
import { useBroadcast } from '../stores/broadcast'
import { useSchedule } from '../stores/schedule'
import { usePultUi } from '../stores/ui'
import { TEXTS } from '../texts'

const broadcast = useBroadcast()
const schedule = useSchedule()
const ui = usePultUi()
const asking = ref(false)
const lock = useTemplateRef('lock')
const main = useTemplateRef('main')
const cancel = useTemplateRef('cancel')

const label = computed(() => {
    if (broadcast.busy === 'start') return 'Запуск…'
    if (broadcast.busy === 'stop') return 'Остановка…'
    return broadcast.running ? 'Стоп' : 'Старт'
})
const blocked = computed(
    () =>
        ui.airLocked ||
        !broadcast.online ||
        !broadcast.canControl ||
        broadcast.busy !== null ||
        schedule.jumping ||
        broadcast.running === null,
)
/** Почему эфир не переключить на другой ролик. */
const skipHint = computed(() => hint.value ?? schedule.airHint)
const skipBlocked = computed(() => blocked.value || !broadcast.running || schedule.airHint !== undefined)
/** Сдвиг меньше секунды не показываем и возвращать нечего. */
const shifted = computed(() => Math.round(broadcast.shift) !== 0)
const hint = computed(() => {
    if (!broadcast.canControl) return TEXTS.noRights
    return ui.airLocked ? TEXTS.locked : undefined
})
const lockTitle = computed(() => {
    if (!broadcast.canControl) return TEXTS.noRights
    return ui.airLocked ? TEXTS.unlock : TEXTS.lock
})

async function ask() {
    asking.value = true
    await nextTick()
    cancel.value?.focus()
}

async function close() {
    asking.value = false
    await nextTick()
    const target = blocked.value ? lock : main
    target.value?.focus()
}

function stop() {
    void broadcast.stop()
    void close()
}

// Пока вопрос висел, закрыли замок, эфир остановили в другом окне или пропала связь.
watch(
    () => broadcast.online && broadcast.running && !ui.airLocked,
    (relevant) => {
        if (!relevant) asking.value = false
    },
)
</script>
<template>
    <div class="tr air">
        <button
            ref="lock"
            type="button"
            class="lk"
            :class="{ open: !ui.airLocked }"
            aria-label="Замок эфира"
            :aria-pressed="ui.airLocked"
            :title="lockTitle"
            :disabled="!broadcast.canControl"
            @click="ui.airLocked = !ui.airLocked"
        >
            <PultIcon :name="ui.airLocked ? 'lock' : 'lockOpen'" />
        </button>
        <div v-if="asking" class="ask" role="group" aria-labelledby="pult-stop" @keydown.esc="close">
            <p id="pult-stop">Остановить эфир на всех подключениях?</p>
            <div>
                <button type="button" class="pbtn red" @click="stop">Остановить</button>
                <button ref="cancel" type="button" class="pbtn" @click="close">{{ TEXTS.cancel }}</button>
            </div>
        </div>
        <template v-else>
            <button
                type="button"
                aria-label="Предыдущий ролик"
                :title="skipHint ?? 'Предыдущий'"
                :disabled="skipBlocked"
                @click="broadcast.sendControl('back')"
            >
                <PultIcon name="previous" />
            </button>
            <button
                ref="main"
                type="button"
                :class="{ go: broadcast.running === false && !broadcast.busy }"
                :title="hint"
                :disabled="blocked"
                @click="broadcast.running ? ask() : broadcast.start()"
            >
                <PultIcon v-if="!broadcast.busy" :name="broadcast.running ? 'stop' : 'play'" />{{ label }}
            </button>
            <button
                type="button"
                aria-label="Следующий ролик"
                :title="skipHint ?? 'Следующий'"
                :disabled="skipBlocked"
                @click="broadcast.sendControl('next')"
            >
                <PultIcon name="next" />
            </button>
            <button
                v-if="shifted"
                type="button"
                class="back"
                :title="skipHint"
                :disabled="skipBlocked"
                @click="broadcast.reset()"
            >
                {{ TEXTS.backToSchedule }}
            </button>
        </template>
    </div>
</template>
<style>
.pult .tr.air {
    grid-template-columns: 46px 46px 1fr 46px;
    .lk.open,
    .lk.open:hover:not(:disabled) {
        background: #55501f;
        box-shadow: inset 0 0 0 2px var(--sel);
        color: #ffe487;
    }
    .back {
        grid-column: 1/-1;
    }
    .ask {
        grid-column: 2/-1;
        padding: 0 0 0 8px;
    }
    .ask button {
        height: 44px;
    }
}
</style>
