<script setup lang="ts">
import { refAutoReset, useEventListener } from '@vueuse/core'
import { computed, nextTick, ref, useTemplateRef, watch } from 'vue'

import { clockText, dayName, lengthText, shiftDay, timer } from '../format'
import PultIcon from '../PultIcon.vue'
import { followGaps } from '../gapFiller'
import { byStart, type ClipEdge, edgeTime, gapsOf, segmentIndexAt, segments } from '../schedule'
import { useBroadcast } from '../stores/broadcast'
import { useSchedule } from '../stores/schedule'
import { usePultUi } from '../stores/ui'
import { TEXTS } from '../texts'
import {
    type Block,
    clampScale,
    clipId,
    DEFAULT_SCALE,
    inRange,
    MIN_CLIP_WIDTH,
    scaleToSlider,
    sliderToScale,
    ticks,
    toBlocks,
} from '../timeline'
import type { Clip, ClipSource } from '../types'
import { type ClipAction, type ClipDraft, useClipDrag } from '../useClipDrag'
import { useCardSync } from '../useCardSync'
import { type DragItem, type DropPoint, refreshDrag, useDropTarget } from '../useDrag'
import { useTimelineView } from '../useTimelineView'
import HoverFrame from './media/HoverFrame.vue'
import TimelineClip from './TimelineClip.vue'
import TimelineEdit from './TimelineEdit.vue'
import TimelineFiller from './TimelineFiller.vue'

/** Сколько следующего дня видно справа. */
const NEXT_DAY_SECONDS = 2 * 3600
/** Куда смотреть в пустом дне, секунды от полуночи. */
const EMPTY_DAY_VIEW = 9 * 3600
const KEY_STEP = 300
const RESIZE_STEP = 300
const SNAP_PIXELS = 8
/** Ширина ролика после нажатия на пачку. */
const PACK_CLIP_WIDTH = 60
/** Где подпись линии «сейчас» закрыла бы час на шкале. */
const HEAD_LEFT = 68
const HEAD_RIGHT = 26
const LOCK_HINT_MS = 2000
/** В самой последней секунде файла кадра уже может не быть. */
const LAST_FRAME = 0.1

const broadcast = useBroadcast()
const schedule = useSchedule()
const ui = usePultUi()
const scroller = useTemplateRef<HTMLElement>('scroller')
const view = useTimelineView(scroller)
const { scale, pixels } = view

useCardSync()

const tolerance = computed(() => SNAP_PIXELS / pixels.value)
const nextDate = computed(() => (schedule.date ? shiftDay(schedule.date, 1) : ''))
const nextName = computed(() => (broadcast.today && nextDate.value ? dayName(nextDate.value, broadcast.today) : ''))
const forwardTitle = computed(() =>
    schedule.date && !schedule.canGoForward ? 'Планировать можно на две недели вперёд' : undefined,
)
const end = computed(() => broadcast.dayLength + NEXT_DAY_SECONDS)
/** Секунды эфира без долей: чаще линию двигать незачем. */
const position = computed(() => (broadcast.position === null ? null : Math.floor(broadcast.position)))
/** Новая заставка из настроек выйдет только после перезапуска, до него эфир крутит прежнюю. */
const filler = computed(() => broadcast.airFiller || broadcast.fillerSource)
const headTime = computed(() => (position.value === null ? '' : schedule.timeText(position.value)))

function trim(clip: Clip, edge: ClipEdge, shift: number): ClipDraft {
    const next = schedule.snappedTrim(clip, edge, edgeTime(clip, edge) + shift, tolerance.value)
    const at = edge === 'start' ? next.in : Math.max(next.in, next.out - LAST_FRAME)

    return { id: clip.id, start: next.start, duration: next.duration, edge, at }
}

const {
    draft,
    start: startClipDrag,
    cancel: cancelClipDrag,
} = useClipDrag({
    allowed: (clip) => schedule.checkEdit(clip),
    move: (clip, shift) => {
        const wanted = clip.start + shift
        const start = schedule.snappedSlotFor(wanted, clip.duration, tolerance.value, clip.id) ?? clip.start

        return { id: clip.id, start, duration: clip.duration }
    },
    resize: (clip, shift) => {
        const wanted = Math.round((clip.duration + shift) / RESIZE_STEP) * RESIZE_STEP

        return { id: clip.id, start: clip.start, duration: schedule.lengthFor(clip, wanted) }
    },
    trimStart: (clip, shift) => trim(clip, 'start', shift),
    trimEnd: (clip, shift) => trim(clip, 'end', shift),
    drop: ({ id, start, duration, edge }, action) => {
        if (action === 'move') schedule.move(id, start)
        else if (edge) schedule.trim(id, edge, edge === 'start' ? start : start + duration)
        else schedule.resize(id, duration)
    },
    timeAt: view.timeAt,
    edgeScroll: view.edgeScroll,
    stopEdgeScroll: view.stopEdgeScroll,
})

/** Отрезки дня. Пока клип тащат, он уже стоит на новом месте. */
const shown = computed(() => {
    const change = draft.value
    if (!change) return schedule.segments
    const clips = schedule.clips.map((clip) =>
        clip.id === change.id ? { ...clip, start: change.start, duration: change.duration } : clip,
    )

    const { dayLength } = broadcast
    const fillers = followGaps(schedule.fillersOf(schedule.date), gapsOf(clips, dayLength))

    return segments(clips, dayLength, fillers)
})
/** Номер отрезка, где сейчас эфир. В прошедшем дне — за последним, в будущем — перед первым. */
const nowIndex = computed(() => {
    const { today } = broadcast

    if (!today || position.value === null || schedule.date > today) return -1
    if (schedule.date < today) return shown.value.length
    const index = segmentIndexAt(shown.value, position.value)

    return index < 0 ? shown.value.length : index
})
const blocks = computed(() =>
    toBlocks(shown.value, scale.value, { nowIndex: nowIndex.value, selected: schedule.selectedClip }),
)
const visible = computed(() => {
    // Узкий клип нарисован шире, чем длится, и у края не должен пропадать.
    const margin = MIN_CLIP_WIDTH / pixels.value

    return inRange(blocks.value, { from: view.range.value.from - margin, to: view.range.value.to })
})
const nextBlocks = computed(() => {
    const { dayLength } = broadcast
    if (view.range.value.to < dayLength) return []
    const list = inRange(schedule.segmentsOf(nextDate.value), { from: 0, to: NEXT_DAY_SECONDS }).map((segment) => ({
        ...segment,
        start: segment.start + dayLength,
        duration: Math.min(segment.duration, NEXT_DAY_SECONDS - segment.start),
    }))

    return toBlocks(list, scale.value, { nowIndex: -1 })
})
const marks = computed(() => {
    const { from, to } = view.range.value

    return ticks(scale.value, { from, to: Math.min(to, broadcast.dayLength) }, broadcast.dayStart)
})
const headX = computed(() => (schedule.isToday && position.value !== null ? position.value * pixels.value : null))

function isUnderHead(mark: number) {
    if (headX.value === null) return false
    const x = mark * pixels.value

    return x > headX.value - HEAD_LEFT && x < headX.value + HEAD_RIGHT
}

function played(block: Block) {
    if (block.state !== 'now' || !broadcast.running || block.duration <= 0) return undefined
    return Math.min(1, (position.value! - block.start) / block.duration)
}

/** С какой стороны осталось «сейчас», если его не видно. */
const away = computed(() => {
    const { today } = broadcast

    if (!today || position.value === null || !schedule.date) return null
    if (schedule.date !== today) return schedule.date > today ? 'left' : 'right'
    const x = headX.value! - view.scrollLeft.value

    return x < 0 ? 'left' : x > view.width.value ? 'right' : null
})

const hint = computed(() => {
    if (!schedule.day || schedule.clips.length || dropPlace.value) return ''
    const past = nowIndex.value === shown.value.length

    return schedule.canEdit && !past ? 'Перетащите ролик сюда. Пока весь день идёт заставка' : 'Весь день — заставка'
})
// Замок

/** Только что пробовали править под замком: подсвечиваем его и пишем причину. */
const lockHint = refAutoReset(false, LOCK_HINT_MS)
const lockTitle = computed(() => {
    if (!broadcast.online) return TEXTS.disconnected
    if (!schedule.canWrite) return TEXTS.noRights
    return ui.timelineLocked ? TEXTS.unlock : TEXTS.lock
})

watch(
    () => schedule.lockedAttempts,
    (attempts) => attempts > 0 && (lockHint.value = true),
)
watch(
    () => ui.timelineLocked,
    () => {
        lockHint.value = false
        cancelClipDrag()
        leaveDrop()
    },
)

// Прокрутка и масштаб

function showDay() {
    if (schedule.isToday && position.value !== null) return view.show(position.value)
    const first = byStart(schedule.clips)[0]

    view.show(first ? first.start : EMPTY_DAY_VIEW - broadcast.dayStart)
}

async function showNow() {
    if (broadcast.today && !schedule.isToday) schedule.select(broadcast.today)
    await nextTick()
    showDay()
    scroller.value?.focus({ preventScroll: true })
}

const readyToShow = computed(() => view.width.value > 0 && !!schedule.day && position.value !== null)

watch(
    () => (readyToShow.value ? schedule.date : ''),
    (date) => date && showDay(),
    { flush: 'post' },
)
watch(nextDate, (date) => date && void schedule.refresh(date), { immediate: true })
watch(
    () => schedule.selectedClip,
    () => {
        const { clip } = schedule
        if (!clip || draft.value) return
        const middle = clip.start + Math.min(clip.duration, view.width.value / pixels.value) / 2

        if (!view.isVisible(middle)) view.show(clip.start)
    },
    { flush: 'post' },
)

/** Точка, которая при смене масштаба остаётся на месте: выбранный клип, линия «сейчас» или середина экрана. */
function anchor() {
    const { clip } = schedule

    if (clip && view.isVisible(clip.start)) return clip.start
    if (schedule.isToday && position.value !== null && view.isVisible(position.value)) return position.value
    return (view.scrollLeft.value + view.width.value / 2) / pixels.value
}

function zoomBySlider(event: Event) {
    void view.zoom(sliderToScale(Number((event.target as HTMLInputElement).value)), anchor())
}

function openPack(key: string, clientX: number) {
    const pack = blocks.value.find((block) => block.key === key)
    if (!pack) return
    const pointed = clientX ? view.timeAt(clientX) : pack.start
    const next = Math.max(scale.value * 2, (PACK_CLIP_WIDTH * pack.count * 3600) / pack.duration)

    void view.zoom(clampScale(next), Math.min(Math.max(pointed, pack.start), pack.start + pack.duration))
}

// Ролик из «Медиа»

const dropPlace = ref<{ media: ClipSource; start: number } | null>(null)

function placeFor(item: DragItem, { clientX }: DropPoint) {
    if (item.type === 'folder' || !schedule.canEdit || item.clip.duration <= 0) return null
    const start = schedule.snappedSlotFor(view.timeAt(clientX), item.clip.duration, tolerance.value)

    return start === null ? null : { media: item.clip, start }
}

function leaveDrop() {
    dropPlace.value = null
    view.stopEdgeScroll()
}

useDropTarget('timeline', {
    over: (item, point) => {
        if (item.type !== 'folder' && ui.timelineLocked) return schedule.checkEdit()
        dropPlace.value = placeFor(item, point)
        if (item.type !== 'folder') view.edgeScroll(point.clientX, refreshDrag)
        return dropPlace.value !== null
    },
    leave: leaveDrop,
    drop: (item, point) => {
        const place = placeFor(item, point)

        if (place) schedule.add(place.media, place.start)
    },
})

const dropBlock = computed<Block | null>(() => {
    if (!dropPlace.value) return null
    const { media, start } = dropPlace.value
    const segment = { ...media, start }

    return { key: 'drop', segment, start, duration: media.duration, state: 'future', count: 1 }
})

/** Прошедшую заставку менять поздно, и она перестаёт быть выбранной. */
const shownGap = computed(() => {
    const { gap } = schedule

    return gap && (schedule.isOnAir(gap) || !schedule.isLocked(gap)) ? gap : null
})

/** Начало клипа, который тащат: на узком клипе подписи не видно. */
const draggedStart = computed(() => dropPlace.value?.start ?? (draft.value?.edge ? null : draft.value?.start) ?? null)
/** Край ролика, который тянут: где он теперь, какой стала длина и какой кадр файла под ним. */
const trimming = computed(() => {
    const change = draft.value
    const clip = change?.edge && schedule.clips.find((item) => item.id === change.id)
    if (!change?.edge || !clip) return null
    const time = change.start + (change.edge === 'end' ? change.duration : 0)

    return {
        x: time * pixels.value,
        text: `${clockText(broadcast.dayStart + time)}, длина ${timer(change.duration)}`,
        file: { path: clip.source },
        seconds: change.at ?? 0,
    }
})

// Клипы: указатель и клавиатура

const findClip = (id: string | undefined) => schedule.clips.find((clip) => clip.id === id)
const targetOf = (event: Event) =>
    (event.target as HTMLElement).closest<HTMLElement>('[data-id], [data-pack], [data-gap]')
const isSelected = ({ segment }: Block) =>
    segment.kind === 'filler'
        ? segment.start === schedule.gap?.start
        : clipId(segment) !== '' && clipId(segment) === schedule.selectedClip
const isLocked = (block: Block) =>
    !schedule.canEdit || (block.segment.kind !== 'filler' && schedule.isLocked(block.segment))

function press(event: PointerEvent) {
    if (event.button !== 0 || (event.target as HTMLElement).closest('.day button')) return
    const clip = findClip(targetOf(event)?.dataset.id)

    const gap = targetOf(event)?.dataset.gap

    if (gap !== undefined) return schedule.selectGap(Number(gap))
    schedule.selectClip(clip?.id ?? null)
    if (!clip) return
    // Палец по закрытому клипу прокручивает таймлайн.
    if (event.pointerType === 'touch' && (!schedule.canEdit || schedule.isLocked(clip))) return
    startClipDrag(event, clip, ((event.target as HTMLElement).dataset.grip ?? 'move') as ClipAction)
}

function click(event: MouseEvent) {
    const key = targetOf(event)?.dataset.pack

    if (key) openPack(key, event.clientX)
}

async function moveByKey(clip: Clip, shift: number) {
    if (schedule.move(clip.id, clip.start + shift) === null) return
    await nextTick()
    const moved = findClip(clip.id)

    if (moved && !view.isVisible(moved.start)) view.show(moved.start)
}

function pressKey(event: KeyboardEvent) {
    const target = targetOf(event)
    const { key } = event

    if (event.metaKey || event.ctrlKey || event.altKey) return
    if (key === 'Escape') {
        schedule.selectClip(null)
        return
    }
    if (target && (key === 'Enter' || key === ' ')) {
        event.preventDefault()
        if (target.dataset.pack) openPack(target.dataset.pack, 0)
        else if (target.dataset.gap !== undefined) schedule.selectGap(Number(target.dataset.gap))
        else schedule.selectClip(target.dataset.id ?? null)
        return
    }
    const { clip } = schedule
    if (!clip) return
    if (key === 'Delete' || key === 'Backspace') {
        event.preventDefault()
        schedule.remove(clip.id)
        scroller.value?.focus({ preventScroll: true })
    } else if (key === 'ArrowLeft' || key === 'ArrowRight') {
        event.preventDefault()
        void moveByKey(clip, key === 'ArrowLeft' ? -KEY_STEP : KEY_STEP)
    }
}

useEventListener(window, 'keydown', (event: KeyboardEvent) => {
    if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.code !== 'KeyZ') return
    if (ui.question || (event.target as HTMLElement).closest?.('input, textarea, dialog')) return
    event.preventDefault()
    schedule.undo()
})
</script>
<template>
    <section class="tl" aria-label="Таймлайн">
        <div class="tb">
            <span class="lkw">
                <button
                    type="button"
                    class="ic lk"
                    :class="{ open: !ui.timelineLocked, hit: lockHint }"
                    aria-label="Замок таймлайна"
                    :aria-pressed="ui.timelineLocked"
                    :title="lockTitle"
                    :disabled="!schedule.canWrite"
                    @click="ui.timelineLocked = !ui.timelineLocked"
                >
                    <PultIcon :name="ui.timelineLocked ? 'lock' : 'lockOpen'" />
                </button>
                <span class="why" role="status">{{ lockHint ? TEXTS.locked : '' }}</span>
            </span>
            <button
                type="button"
                class="ic"
                aria-label="Отменить"
                :title="schedule.editHint ?? 'Отменить (⌘Z)'"
                :disabled="!schedule.canUndo || !schedule.canEdit"
                @click="schedule.undo()"
            >
                <PultIcon name="undo" />
            </button>
            <button
                type="button"
                class="ic"
                aria-label="День раньше"
                :disabled="!schedule.date"
                @click="schedule.shiftDay(-1)"
            >
                <PultIcon name="caretLeft" />
            </button>
            <b class="dn" aria-live="polite">{{ schedule.title }}</b>
            <button
                type="button"
                class="ic"
                aria-label="День позже"
                :title="forwardTitle"
                :disabled="!schedule.canGoForward"
                @click="schedule.shiftDay(1)"
            >
                <PultIcon name="caretRight" />
            </button>
            <TimelineEdit v-if="schedule.clip" :key="schedule.clip.id" :clip="schedule.clip" :date="schedule.date" />
            <TimelineFiller
                v-else-if="shownGap"
                :key="`${schedule.date} ${shownGap.start}`"
                :gap="shownGap"
                :date="schedule.date"
            />
            <span class="sp" />
            <label class="zoom" :class="{ changed: scale !== DEFAULT_SCALE }">
                <span>Масштаб</span>
                <input
                    type="range"
                    min="0"
                    max="100"
                    step="any"
                    aria-label="Масштаб таймлайна"
                    :aria-valuetext="`На экране ${lengthText(view.width.value / pixels)}`"
                    :value="scaleToSlider(scale)"
                    @input="zoomBySlider"
                />
            </label>
        </div>
        <div class="scw">
            <button
                v-if="away"
                type="button"
                class="nowb num"
                :class="{ r: away === 'right', no: !broadcast.running }"
                @click="showNow"
            >
                {{ away === 'left' ? `‹ Сейчас ${headTime}` : `Сейчас ${headTime} ›` }}
            </button>
            <div
                ref="scroller"
                class="sc"
                data-drop="timeline"
                tabindex="0"
                role="group"
                aria-label="Таймлайн дня"
                @pointerdown="press"
                @click="click"
                @keydown="pressKey"
            >
                <div class="tk" :style="{ width: `${end * pixels}px` }">
                    <div
                        v-for="mark in marks"
                        :key="mark"
                        class="tick num"
                        :class="{ hid: isUnderHead(mark) }"
                        :style="{ left: `${mark * pixels}px` }"
                    >
                        {{ schedule.timeText(mark) }}
                    </div>
                    <div class="lane">
                        <TimelineClip
                            v-for="block in visible"
                            :key="block.key"
                            :block="block"
                            :pixels="pixels"
                            :day-start="broadcast.dayStart"
                            :filler="filler"
                            :selected="isSelected(block)"
                            :locked="isLocked(block)"
                            :dragged="draft !== null && clipId(block.segment) === draft.id"
                            :played="played(block)"
                        />
                        <TimelineClip
                            v-for="block in nextBlocks"
                            :key="`next-${block.key}`"
                            :block="block"
                            :pixels="pixels"
                            :day-start="broadcast.dayStart"
                            :filler="filler"
                            passive="next"
                        />
                        <TimelineClip
                            v-if="dropBlock"
                            :block="dropBlock"
                            :pixels="pixels"
                            :day-start="broadcast.dayStart"
                            :filler="filler"
                            passive="drop"
                        />
                    </div>
                    <div v-if="nextName" class="day" :style="{ left: `${broadcast.dayLength * pixels}px` }">
                        <button
                            type="button"
                            :title="forwardTitle || 'Открыть этот день'"
                            :disabled="!schedule.canGoForward"
                            @click="schedule.shiftDay(1)"
                        >
                            {{ nextName }}
                        </button>
                    </div>
                    <div
                        v-if="headX !== null"
                        class="ph"
                        :class="{ no: !broadcast.running }"
                        :style="{ left: `${headX}px` }"
                    >
                        <b class="num">{{ headTime }}</b>
                    </div>
                    <b v-if="draggedStart !== null" class="at num" :style="{ left: `${draggedStart * pixels}px` }">
                        {{ schedule.timeText(draggedStart) }}
                    </b>
                </div>
            </div>
            <div v-if="trimming" class="edge" :style="{ '--x': `${trimming.x - view.scrollLeft.value}px` }">
                <HoverFrame :file="trimming.file" :seconds="trimming.seconds" />
                <b class="at num">{{ trimming.text }}</b>
            </div>
            <div v-if="!schedule.day" class="drop" role="status">
                <span v-if="schedule.loadError" class="fail">
                    Расписание не загружено: {{ schedule.loadError }}
                    <button type="button" class="pbtn" @click="schedule.load(schedule.date)">{{ TEXTS.retry }}</button>
                </span>
                <span v-else>Загружаем расписание…</span>
            </div>
            <div v-else-if="hint" class="drop">
                <span>{{ hint }}</span>
            </div>
        </div>
    </section>
</template>
<style>
.pult .tl {
    .lkw {
        position: relative;
        flex: none;
    }
    .lk.open,
    .lk.open:hover:not(:disabled) {
        background: #55501f;
        box-shadow: inset 0 0 0 2px var(--sel);
        color: #ffe487;
    }
    .lk.hit {
        background: var(--sel);
        color: #1d1700;
    }
    .why {
        position: absolute;
        top: calc(100% + 6px);
        left: 0;
        z-index: 20;
        padding: 0 10px;
        border-radius: 6px;
        background: var(--sel);
        color: #1d1700;
        font-size: 14px;
        font-weight: 500;
        line-height: 30px;
        white-space: nowrap;
        pointer-events: none;
    }
    .why:empty {
        display: none;
    }
    .drop span {
        margin: 0 16px;
        text-align: center;
    }
    .drop .fail {
        display: flex;
        flex-wrap: wrap;
        gap: 8px 12px;
        align-items: center;
        justify-content: center;
        pointer-events: auto;
    }
    .at {
        position: absolute;
        top: 6px;
        z-index: 8;
        height: 21px;
        padding: 0 7px;
        border-radius: 5px;
        background: var(--sel);
        color: #1d1700;
        font-size: 13px;
        font-weight: 600;
        line-height: 21px;
        white-space: nowrap;
        pointer-events: none;
    }
    .edge {
        position: absolute;
        bottom: calc(100% + 4px);
        left: clamp(0px, var(--x) - 96px, 100% - 192px);
        z-index: 30;
        width: 192px;
        aspect-ratio: 16/9;
        pointer-events: none;
    }
    /* Подпись не уходит за край экрана вместе с краем ролика. */
    .edge .at {
        top: calc(100% + 10px);
        left: 50%;
        transform: translateX(-50%);
    }
    .day button::before {
        content: '';
        position: absolute;
        inset: 0 0 -8px;
    }
    @container (max-width:560px) {
        .tb .ic {
            width: 40px;
            height: 40px;
        }
        /* На телефоне масштаб спрятан, но после нажатия на пачку роликов нужен путь назад. */
        .zoom.changed {
            display: flex !important;
            min-height: 40px;
        }
        .zoom input {
            height: 40px;
        }
    }
}
</style>
