<script setup lang="ts">
import { computed } from 'vue'

import { hoursMinutes, shiftDay } from '../format'
import { fillerTitle, isSameFiller, segmentIndexAt } from '../schedule'
import { useBroadcast } from '../stores/broadcast'
import { useSchedule } from '../stores/schedule'
import { TEXTS } from '../texts'
import type { Segment } from '../types'
import FrameThumb from './FrameThumb.vue'

const broadcast = useBroadcast()
const schedule = useSchedule()

const today = computed(() => (broadcast.today ? schedule.segmentsOf(broadcast.today) : []))
const tomorrow = computed(() => (broadcast.today ? schedule.segmentsOf(shiftDay(broadcast.today, 1)) : []))
/** Место в дне с точностью до минуты: чаще список не перерисовываем. */
const minute = computed(() => Math.floor((broadcast.position ?? 0) / 60) * 60)

/** Номер первого отрезка, который ещё впереди. */
const nextIndex = computed(() => {
    const index = segmentIndexAt(today.value, broadcast.position ?? 0)

    if (index < 0) return today.value.length
    if (!broadcast.running) return index
    // Время ролика уже подошло, но сервер ещё доигрывает заставку.
    const late = broadcast.current?.kind === 'filler' && today.value[index]?.kind !== 'filler'

    return late ? index : index + 1
})

function toRow(segment: Segment, start: number) {
    return {
        key: `${segment.start} ${segment.source}`,
        kind: segment.kind,
        name: segment.kind === 'filler' ? fillerTitle(segment) : segment.name,
        source: segment.source || (segment.kind === 'filler' ? broadcast.airFiller || broadcast.fillerSource : ''),
        time: hoursMinutes(broadcast.dayStart + start),
    }
}

const todayRows = computed(() =>
    today.value
        .slice(nextIndex.value)
        .map((segment) =>
            toRow(segment, broadcast.running ? segment.start - broadcast.shift : Math.max(segment.start, minute.value)),
        ),
)
const tomorrowRows = computed(() => {
    const [first, ...rest] = tomorrow.value
    // Ролик и заставка через полночь — один пункт, а не два.
    const joined = isSameFiller(first, today.value.at(-1)) || (first?.start ?? 0) < 0

    return (joined ? rest : tomorrow.value).map((segment) => toRow(segment, segment.start))
})
const groups = computed(() =>
    [
        { title: '', rows: todayRows.value },
        { title: TEXTS.tomorrow, rows: tomorrowRows.value },
    ].filter(({ rows }) => rows.length > 0),
)

const loadError = computed(() => {
    const { today: date } = broadcast

    return date ? (schedule.loadErrors[date] ?? schedule.loadErrors[shiftDay(date, 1)]) : undefined
})

function reload() {
    if (!broadcast.today) return
    void schedule.load(broadcast.today)
    void schedule.load(shiftDay(broadcast.today, 1))
}
</script>
<template>
    <section aria-label="Дальше в эфире">
        <h2 class="h">Дальше</h2>
        <div class="nxl" tabindex="0" role="region" aria-label="Что пойдёт дальше">
            <template v-for="group in groups" :key="group.title">
                <h3 v-if="group.title">{{ group.title }}</h3>
                <div v-for="row in group.rows" :key="row.key" class="nx">
                    <FrameThumb :source="row.source" :kind="row.kind" />
                    <span>
                        <b :title="row.name">{{ row.name }}</b>
                        <small class="num">{{ TEXTS.startsAt }} {{ row.time }}</small>
                    </span>
                </div>
            </template>
            <p v-if="loadError" class="stub">
                Расписание не загружено: {{ loadError }}
                <button type="button" class="again" @click="reload">{{ TEXTS.retry }}</button>
            </p>
            <p v-else-if="!groups.length" class="stub">
                {{ today.length ? 'Дальше ничего нет' : 'Загрузка…' }}
            </p>
        </div>
    </section>
</template>
<style>
/* Список пустеет и наполняется, а таймлайн под ним стоит на месте. */
.pult .nxl {
    height: 134px;
}
.pult .nxl .again {
    color: var(--ink);
    text-decoration: underline;
    text-underline-offset: 2px;
}
</style>
