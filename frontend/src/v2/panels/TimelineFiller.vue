<script setup lang="ts">
import { computed, ref } from 'vue'

import { cardName, cardTime } from '../gapFiller'
import { useBroadcast } from '../stores/broadcast'
import { useSchedule } from '../stores/schedule'
import { useStartCards } from '../stores/startCards'
import { usePultUi } from '../stores/ui'
import type { ClipSource, Segment } from '../types'
import GapFillerDialog from './GapFillerDialog.vue'

/** Правка заставки в выбранном промежутке. */
const props = defineProps<{ gap: Segment; date: string }>()

const broadcast = useBroadcast()
const schedule = useSchedule()
const cards = useStartCards()
const ui = usePultUi()
const choosing = ref(false)
/** Нажали «Начало в…», картинка ещё готовится. */
const preparing = ref(false)

const now = computed(() => schedule.isOnAir(props.gap, props.date))
const disabled = computed(
    () =>
        !schedule.canEdit ||
        preparing.value ||
        (now.value ? !broadcast.online : schedule.isLocked(props.gap, props.date)),
)
const title = computed(() => `Заставка с ${schedule.timeText(props.gap.start)}`)
/** Время следующего ролика. Пусто — дальше в этом дне ничего нет. */
const nextTime = computed(() => {
    const clip = schedule.clipAfter(props.gap.start, props.date)

    return clip ? schedule.timeText(clip.start) : ''
})
const isCard = computed(() => cardTime(props.gap.source) !== '')
const other = computed(() => (props.gap.own && !isCard.value ? props.gap.name : 'Другая…'))

async function set(media: ClipSource | null) {
    const { start } = props.gap
    const { date } = props
    const onAir = now.value
    if (!schedule.setFiller(start, media, { date, now: onAir }) || !onAir) return
    if (!(await schedule.flush())) return
    // При сдвиге возврат к расписанию перескочил бы ролик. Тогда правку покажет следующий повтор заставки.
    if (broadcast.shift === 0 && broadcast.current?.kind === 'filler') await broadcast.reset()
}

async function setCard() {
    const time = nextTime.value
    const { channel } = broadcast

    preparing.value = true
    try {
        const card = await cards.prepare(time)

        // Если ролик успели сдвинуть, время на картинке поправит сверка.
        if (broadcast.channel === channel && schedule.canEdit) await set(card)
    } catch (error) {
        ui.fail(`Картинка «${cardName(time)}» не загружена, заставка прежняя`, error)
    } finally {
        preparing.value = false
    }
}
</script>
<template>
    <div class="edit gapf">
        <b :title="gap.own ? gap.name : broadcast.fillerName">{{ title }}</b>
        <template v-if="now">
            <span class="cur">{{ gap.own ? gap.name : `Общая: ${broadcast.fillerName}` }}</span>
            <button type="button" class="pbtn" :disabled="disabled" :title="schedule.editHint" @click="choosing = true">
                {{ preparing ? 'Готовим…' : 'Сменить сейчас' }}
            </button>
        </template>
        <div v-else class="opts" role="group" :aria-label="title">
            <button
                type="button"
                class="pbtn"
                :aria-pressed="!gap.own"
                :disabled="disabled"
                :title="schedule.editHint ?? broadcast.fillerName"
                @click="gap.own && set(null)"
            >
                Общая<span class="nm2">: {{ broadcast.fillerName }}</span>
            </button>
            <button
                v-if="nextTime"
                type="button"
                class="pbtn"
                :aria-pressed="isCard"
                :disabled="disabled"
                :title="schedule.editHint"
                @click="!isCard && setCard()"
            >
                {{ preparing ? 'Готовим…' : cardName(nextTime) }}
            </button>
            <button
                type="button"
                class="pbtn"
                :aria-pressed="!!gap.own && !isCard"
                :disabled="disabled"
                :title="schedule.editHint ?? 'Выбрать видео или картинку'"
                @click="choosing = true"
            >
                {{ other }}
            </button>
        </div>
        <GapFillerDialog
            v-if="choosing"
            :title="title"
            :current="gap.source"
            :now="now"
            :disabled="disabled"
            :card-for="now && !isCard ? nextTime : ''"
            @choose="set"
            @card="setCard"
            @close="choosing = false"
        />
    </div>
</template>
<style>
.pult .gapf {
    > b {
        flex: none;
    }
    .cur {
        overflow: hidden;
        color: var(--muted);
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    .opts {
        display: flex;
        gap: 4px;
        min-width: 0;
    }
    .opts .pbtn {
        overflow: hidden;
        max-width: 230px;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    .opts .pbtn[aria-pressed='true'] {
        background: #1f66c1;
        color: #fff;
    }
    @container (max-width:960px) {
        /* Кнопкам нужна вся ширина: на другую строку уходит масштаб. */
        &.edit {
            flex-basis: 430px;
        }
        .nm2 {
            display: none;
        }
    }
    @container (max-width:560px) {
        &.edit {
            flex: none;
            flex-wrap: wrap;
        }
        .opts {
            width: 100%;
        }
        .opts .pbtn {
            flex: 1 1 auto;
        }
    }
}
</style>
