<script setup lang="ts">
import { computed } from 'vue'

import { bytesText } from '../bytes'
import { clockText, gigabytes, lengthText } from '../format'
import { useBroadcast } from '../stores/broadcast'
import { useMedia } from '../stores/media'
import { useSchedule } from '../stores/schedule'
import { TEXTS } from '../texts'

// С этих значений цифра краснеет: пора вмешаться.
const HIGH_CPU_PERCENT = 90
const HIGH_MEMORY_SHARE = 0.9
const LOW_DISK_BYTES = 20 * 1024 ** 3

const broadcast = useBroadcast()
const media = useMedia()
const schedule = useSchedule()

const lastData = computed(() => (broadcast.clockSeconds === null ? '' : clockText(broadcast.clockSeconds)))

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
    <footer class="foot num">
        <template v-if="broadcast.online">
            <span><i class="dot ok" />{{ TEXTS.connected }}</span>
            <span>{{ broadcast.running ? TEXTS.onAir : TEXTS.stopped }}</span>
            <span v-if="shift">
                Сдвиг расписания <b>{{ shift }}</b>
            </span>
            <span v-if="schedule.saveFailed" class="er">
                Расписание не сохранено <button type="button" @click="schedule.retrySave()">{{ TEXTS.retry }}</button>
            </span>
            <span v-for="(item, index) in load" :key="item.label" :class="{ sys: index === 0, er: item.high }">
                {{ item.label }} <b>{{ item.value }}</b>
            </span>
        </template>
        <template v-else-if="lastData">
            <span class="er">
                <i class="dot err" />{{ TEXTS.disconnected }}, данные на <b>{{ lastData }}</b>
            </span>
            <span>{{ TEXTS.reconnecting }}</span>
        </template>
        <span v-else><i class="dot conn" />Подключаемся к серверу…</span>
    </footer>
</template>
