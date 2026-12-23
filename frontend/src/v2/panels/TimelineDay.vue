<script setup lang="ts">
import { computed } from 'vue'

import { dayName } from '../format'
import { followGaps } from '../gapFiller'
import { placeOnAir } from '../onAir'
import { gapsOf, segmentIndexAt, segments } from '../schedule'
import { useBroadcast } from '../stores/broadcast'
import { useSchedule } from '../stores/schedule'
import { TEXTS } from '../texts'
import { type Block, clipId, inRange, MIN_CLIP_WIDTH, ticks, type TimeRange, toBlocks } from '../timeline'
import type { Clip, ClipSource } from '../types'
import type { ClipDraft } from '../useClipDrag'
import TimelineClip from './TimelineClip.vue'

/** Где подпись линии «сейчас» закрыла бы час на шкале. */
const HEAD_LEFT = 88
const HEAD_RIGHT = 38
/** То же для названия дня. */
const NAME_WIDTH = 170
const NAME_SHIFT = 42
const NOTE_MIN_WIDTH = 260

/** Один день на ленте. Рисует только то, что попало в `range`. */
const props = defineProps<{
    date: string
    /** Видимая часть, секунды от начала дня. */
    range: TimeRange
    scale: number
    /** Пикселей в секунде. */
    pixels: number
    /** Какая часть дня сейчас на экране, пиксели от его начала. */
    seen: { left: number; width: number }
    /** Ширина экрана таймлайна. */
    viewWidth: number
    /** Где линия «сейчас», пиксели от начала этого дня. */
    headX: number | null
    /** Клип этого дня, который тащат. */
    draft: ClipDraft | null
    /** Остальные выбранные ролики этого дня, которые едут вместе с ним. */
    along: readonly Clip[]
    /** Куда встанет ролик из «Медиа». */
    drop: { media: ClipSource; start: number } | null
}>()

const broadcast = useBroadcast()
const schedule = useSchedule()

const width = computed(() => broadcast.dayLength * props.pixels)
const day = computed(() => schedule.days[props.date] ?? null)
const error = computed(() => (day.value ? undefined : schedule.loadErrors[props.date]))
const name = computed(() => {
    const { today } = broadcast
    if (!today) return ''
    const short = dayName(props.date, today)
    const full = dayName(props.date, '')

    return short === full ? full : `${short}, ${full}`
})
/** Новая заставка из настроек выйдет только после перезапуска, до него эфир крутит прежнюю. */
const filler = computed(() => broadcast.airFiller || broadcast.fillerSource)

/** Отрезки дня. Пока клип тащат, он уже стоит на новом месте. */
const shown = computed(() => {
    const change = props.draft
    if (!change && !props.along.length) return schedule.segmentsOf(props.date)
    const own = schedule.clipsOf(props.date)
    const dragged = own.find(({ id }) => id === change?.id)
    const clips =
        change?.air && dragged
            ? placeOnAir(own, dragged, change.start)
            : own.map((clip) =>
                  clip.id === change?.id
                      ? { ...clip, start: change.start, duration: change.duration }
                      : (props.along.find(({ id }) => id === clip.id) ?? clip),
              )
    const { dayLength } = broadcast

    return segments(clips, dayLength, followGaps(schedule.fillersOf(props.date), gapsOf(clips, dayLength)))
})
/** Секунды эфира без долей: чаще пересчитывать незачем. */
const position = computed(() => {
    const { today, position: seconds } = broadcast

    return props.date === today && seconds !== null ? Math.floor(seconds) : null
})
/** Номер отрезка, где сейчас эфир. В прошедшем дне — за последним, в будущем — перед первым. */
const nowIndex = computed(() => {
    const { today } = broadcast

    if (position.value === null) return today && props.date < today ? shown.value.length : -1
    const index = segmentIndexAt(shown.value, position.value)

    return index < 0 ? shown.value.length : index
})
const blocks = computed(() =>
    toBlocks(shown.value, props.scale, { nowIndex: nowIndex.value, selected: schedule.selectedClips }),
)
const visible = computed(() => {
    // Узкий клип нарисован шире, чем длится, и у края не должен пропадать.
    const margin = MIN_CLIP_WIDTH / props.pixels

    return inRange(blocks.value, { from: props.range.from - margin, to: props.range.to })
})
const marks = computed(() => {
    const { from, to } = props.range

    return ticks(props.scale, { from: Math.max(0, from), to: Math.min(to, broadcast.dayLength) }, broadcast.dayStart)
})

const dropBlock = computed<Block | null>(() => {
    if (!props.drop) return null
    const { media, start } = props.drop

    return { key: 'drop', segment: { ...media, start }, start, duration: media.duration, state: 'future', count: 1 }
})
const hint = computed(() => {
    if (!day.value || day.value.clips.length || props.drop) return ''
    const past = nowIndex.value === shown.value.length

    return schedule.canEdit && !past ? 'Перетащите ролик сюда' : 'Весь день — заставка'
})

/** Надпись стоит посередине видимой части дня. На узком кусочке её не показываем. */
const noteStyle = computed(() => {
    const { left, width: seen } = props.seen

    return seen < Math.min(NOTE_MIN_WIDTH, props.viewWidth / 2) ? null : { left: `${left}px`, width: `${seen}px` }
})
/** Линия «сейчас» у самого начала дня закрыла бы его название. */
const nameLeft = computed(() =>
    props.headX !== null && Math.abs(props.headX) < NAME_SHIFT ? props.headX + NAME_SHIFT : 0,
)

function isCovered(mark: number) {
    const x = mark * props.pixels
    if (x < NAME_WIDTH) return true

    return props.headX !== null && x > props.headX - HEAD_LEFT && x < props.headX + HEAD_RIGHT
}

function played(block: Block) {
    if (block.state !== 'now' || !broadcast.running || block.duration <= 0) return undefined
    return Math.min(1, (position.value! - block.start) / block.duration)
}

const isSelected = ({ segment }: Block) =>
    segment.kind === 'filler'
        ? schedule.selectedDate === props.date && segment.start === schedule.gap?.start
        : schedule.selectedClips.includes(clipId(segment))
const isRemovable = ({ segment, count, state }: Block) =>
    count === 1 &&
    state === 'now' &&
    segment.kind !== 'filler' &&
    schedule.removeHint(segment as Clip, props.date) === undefined
const isHeld = ({ segment }: Block) => props.draft !== null && clipId(segment) === props.draft.id
const isDragged = (block: Block) => isHeld(block) || props.along.some(({ id }) => id === clipId(block.segment))
const isLocked = (block: Block) =>
    !schedule.canEdit || (block.segment.kind !== 'filler' && schedule.isLocked(block.segment, props.date))
</script>
<template>
    <div class="day" :data-day="date" role="group" :aria-label="name" :style="{ width: `${width}px` }">
        <!-- Шкала остаётся сверху, когда слои листают, а линии идут через всю высоту. -->
        <div class="ruler">
            <div
                v-for="mark in marks"
                :key="mark"
                class="tick num"
                :class="{ hid: isCovered(mark) }"
                :style="{ left: `${mark * pixels}px` }"
            >
                {{ schedule.timeText(mark) }}
            </div>
            <b class="dname" :style="{ left: `${nameLeft}px` }">{{ name }}</b>
        </div>
        <i v-for="mark in marks" :key="mark" class="tick" :style="{ left: `${mark * pixels}px` }" />
        <div class="lane" :class="{ wait: !day }">
            <TimelineClip
                v-for="block in visible"
                :key="block.key"
                :block="block"
                :pixels="pixels"
                :day-start="broadcast.dayStart"
                :filler="filler"
                :selected="isSelected(block)"
                :locked="isLocked(block)"
                :removable="isRemovable(block)"
                :dragged="isDragged(block)"
                :class="{ lifted: isHeld(block) && draft?.lift !== undefined }"
                :played="played(block)"
            />
            <TimelineClip
                v-if="dropBlock"
                :block="dropBlock"
                :pixels="pixels"
                :day-start="broadcast.dayStart"
                :filler="filler"
                passive
            />
        </div>
        <div v-if="noteStyle && (!day || hint)" class="dhint" :style="noteStyle">
            <span v-if="error" class="fail" role="status">
                Расписание не загружено: {{ error }}
                <button type="button" class="pbtn" @click="schedule.load(date)">{{ TEXTS.retry }}</button>
            </span>
            <span v-else>{{ day ? hint : 'Загружаем расписание…' }}</span>
        </div>
    </div>
</template>
<style>
.pult .day {
    position: absolute;
    top: 0;
    bottom: 0;
    border-left: 2px solid #e4e4e4;
    .ruler {
        position: sticky;
        top: 0;
        z-index: 9;
        height: var(--ruler);
        margin-left: -2px;
        border-left: 2px solid #e4e4e4;
        background: var(--bg);
    }
    .dname {
        position: absolute;
        top: 0;
        left: 0;
        padding: 0 9px;
        font-size: 13px;
        font-weight: 600;
        line-height: 32px;
        white-space: nowrap;
        pointer-events: none;
    }
    .lane.wait {
        background: #ffffff0d;
    }
    .dhint {
        position: absolute;
        bottom: var(--foot);
        display: grid;
        height: var(--air);
        place-items: center;
        z-index: 7;
        pointer-events: none;
    }
    .dhint span {
        margin: 0 16px;
        padding: 9px 16px;
        border-radius: 8px;
        background: #1a1a1ae8;
        text-align: center;
    }
    .dhint .fail {
        display: flex;
        flex-wrap: wrap;
        gap: 8px 12px;
        align-items: center;
        justify-content: center;
        pointer-events: auto;
    }
}
</style>
