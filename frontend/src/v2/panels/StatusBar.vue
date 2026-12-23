<script setup lang="ts">
import { refAutoReset } from '@vueuse/core'
import { computed, watch } from 'vue'

import { bytesText } from '../bytes'
import { saveView } from '../drafts'
import { gigabytes, lengthText } from '../format'
import PultIcon from '../PultIcon.vue'
import { useBroadcast } from '../stores/broadcast'
import { useLayers } from '../stores/layers'
import { useMedia } from '../stores/media'
import { useSchedule } from '../stores/schedule'
import { TEXTS } from '../texts'

// С этих значений цифра краснеет: пора вмешаться.
const HIGH_CPU_PERCENT = 90
const HIGH_MEMORY_SHARE = 0.9
const LOW_DISK_BYTES = 20 * 1024 ** 3
const SAVED_MS = 3000

const broadcast = useBroadcast()
const media = useMedia()
const schedule = useSchedule()
const layers = useLayers()

const justSaved = refAutoReset(false, SAVED_MS)
/** До первого ответа сервера связь ещё не потеряна. */
const connecting = computed(() => !broadcast.online && broadcast.lastMessageAt === null)
const problem = computed(() => {
    const problems = [schedule.problem, layers.problem]

    return problems.includes('link') ? 'link' : problems.includes('refused') ? 'refused' : ''
})
const view = computed(() =>
    connecting.value
        ? null
        : saveView({
              online: broadcast.online,
              unsaved: schedule.unsaved || layers.unsaved,
              problem: problem.value,
              justSaved: justSaved.value,
          }),
)

watch(
    () => Math.max(schedule.savedAt, layers.savedAt),
    (time) => (justSaved.value = time > 0),
)

function retrySave() {
    schedule.retrySave()
    layers.retrySave()
}

const shift = computed(() => {
    const seconds = Math.round(broadcast.shift)

    // Эфир впереди расписания — всё выйдет раньше, поэтому минус.
    return seconds === 0 ? '' : `${seconds > 0 ? '−' : '+'}${lengthText(Math.abs(seconds))}`
})

const load = computed(() => {
    const { system } = broadcast
    if (!system) return []
    const { cpu, memory, storage } = system
    const items = [
        { label: 'CPU', value: `${Math.round(cpu.usage)}%`, high: cpu.usage >= HIGH_CPU_PERCENT },
        {
            label: 'RAM',
            value: `${gigabytes(memory.used)} из ${gigabytes(memory.total)} ГБ`,
            high: memory.used / memory.total >= HIGH_MEMORY_SHARE,
        },
    ]

    if (media.usedBytes !== null) {
        items.push({ label: 'Медиа занимает', value: bytesText(media.usedBytes), high: false })
    }
    if (storage) {
        items.push({ label: 'Свободно', value: bytesText(storage.free), high: storage.free < LOW_DISK_BYTES })
    }
    return items
})
</script>
<template>
    <footer class="foot num" :class="{ told: view }">
        <div class="save" role="status">
            <Transition name="save">
                <span v-if="view === 'saved'" class="good"><PultIcon name="check" />{{ TEXTS.saved }}</span>
                <span v-else-if="view === 'waiting'" class="er">
                    <PultIcon name="warning" />
                    <span class="lines">
                        <span>{{ TEXTS.unsaved }}. {{ TEXTS.disconnected }}</span>
                        <span>Изменения сохранятся при подключении</span>
                    </span>
                </span>
                <span v-else-if="view === 'refused'" class="er">
                    <PultIcon name="warning" />{{ TEXTS.unsaved }}
                    <button type="button" @click="retrySave">{{ TEXTS.retry }}</button>
                </span>
                <span v-else-if="view === 'offline'" class="er">
                    <PultIcon name="warning" />{{ TEXTS.disconnected }}
                </span>
            </Transition>
        </div>
        <template v-if="broadcast.online">
            <span><i class="dot ok" />{{ TEXTS.connected }}</span>
            <span>{{ broadcast.running ? TEXTS.onAir : TEXTS.stopped }}</span>
            <span v-if="shift">
                Сдвиг расписания <b>{{ shift }}</b>
            </span>
            <span v-for="(item, index) in load" :key="item.label" :class="{ sys: index === 0, er: item.high }">
                {{ item.label }} <b>{{ item.value }}</b>
            </span>
        </template>
        <span v-else-if="connecting"><i class="dot conn" />Подключаемся к серверу…</span>
    </footer>
</template>
<style>
.pult {
    .foot .save {
        display: contents;
    }
    .foot .save > span {
        font-size: 14px;
        font-weight: 500;
    }
    .foot .save svg {
        flex: none;
        width: 18px;
        height: 18px;
        fill: currentColor;
    }
    .foot .good {
        color: #6fdc83;
    }
    .foot .lines {
        display: flex;
        flex-wrap: wrap;
        gap: 0 12px;
    }
    .good.save-leave-active {
        transition: opacity 0.4s;
    }
    .good.save-leave-to {
        opacity: 0;
    }
    @container (max-width:960px) {
        /* Таймлайн выше экрана: строка о сохранении держится у нижнего края. */
        .foot.told {
            position: sticky;
            bottom: 0;
            z-index: 40;
        }
        .foot .save > span {
            width: 100%;
        }
        .foot .save button {
            min-height: 40px;
        }
    }
}
</style>
