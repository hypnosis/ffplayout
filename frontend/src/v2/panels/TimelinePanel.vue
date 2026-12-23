<script setup lang="ts">
import { refAutoReset, useEventListener } from '@vueuse/core'
import { computed, nextTick, shallowRef, useTemplateRef, watch } from 'vue'

import { clockText, dayName, daysBetween, lengthText, timer } from '../format'
import { startDay } from '../midnight'
import PultIcon from '../PultIcon.vue'
import { placeOnAir } from '../onAir'
import { type ClipEdge, createClip, edgeTime, resizeLive } from '../schedule'
import { useBroadcast } from '../stores/broadcast'
import { useHistory } from '../stores/history'
import { useLayers } from '../stores/layers'
import { type Carried, type DayChange, type Landing, useSchedule } from '../stores/schedule'
import { usePultUi } from '../stores/ui'
import { TEXTS } from '../texts'
import {
    type Block,
    clampScale,
    DEFAULT_SCALE,
    type RibbonPoint,
    scaleToSlider,
    sliderToScale,
    SNAP_PIXELS,
} from '../timeline'
import type { Clip, ClipSource } from '../types'
import { type AirMove, type ClipAction, type ClipDraft, useClipDrag } from '../useClipDrag'
import { useCardSync } from '../useCardSync'
import { useLayerDrag } from '../useLayerDrag'
import { drag, type DragItem, type DropPoint, refreshDrag, useDropTarget } from '../useDrag'
import { useMarker } from '../useMarker'
import { usePinch } from '../usePinch'
import { useRibbon } from '../useRibbon'
import { useTogether, withMod } from '../useTogether'
import HoverFrame from './media/HoverFrame.vue'
import TimelineClip from './TimelineClip.vue'
import TimelineDay from './TimelineDay.vue'
import TimelineEdit from './TimelineEdit.vue'
import TimelineFiller from './TimelineFiller.vue'
import TimelineTracks from './TimelineTracks.vue'

const KEY_STEP = 300
const MARKER_KEY_STEP = 60
const RESIZE_STEP = 300
/** Ширина ролика после нажатия на пачку. */
const PACK_CLIP_WIDTH = 60
const LOCK_HINT_MS = 2000
/** Столько же длится анимация облачка. */
const PUFF_MS = 500
/** Место под короткую подпись у края экрана и под каждую букву длинной. */
const LABEL_ROOM = 80
const LETTER_ROOM = 8
/** Длиннее имя ролика в подписи обрывается. */
const NAME_LETTERS = 24
/** В самой последней секунде файла кадра уже может не быть. */
const LAST_FRAME = 0.1
const NO_CHANGE: readonly DayChange[] = []
const NO_CLIPS: ReadonlySet<string> = new Set()

const broadcast = useBroadcast()
const schedule = useSchedule()
const layers = useLayers()
const history = useHistory()
const ui = usePultUi()
const section = useTemplateRef('section')
const scroller = useTemplateRef<HTMLElement>('scroller')
/** Пока что-то тащат, ленту под указателем не перестраиваем. */
const view = useRibbon(
    scroller,
    () => shownDraft.value !== null || drag.item !== null || marker.held.value || layerDrag.action.value !== null,
)
const layerDrag = useLayerDrag(view, () => [...(scroller.value?.querySelectorAll<HTMLElement>('[data-track]') ?? [])])
const together = useTogether()
const marker = useMarker(view, scroller)
const { scale, pixels } = view

useCardSync()

const tolerance = computed(() => SNAP_PIXELS / pixels.value)
const canGoForward = computed(() => schedule.date !== '' && schedule.date < schedule.lastDate)
const forwardTitle = computed(() =>
    schedule.date && !canGoForward.value ? 'Планировать можно на две недели вперёд' : undefined,
)
/** Секунды эфира без долей: чаще линию двигать незачем. */
const position = computed(() => (broadcast.position === null ? null : Math.floor(broadcast.position)))
/** Без связи не знаем, идёт ли эфир. */
const live = computed(() => broadcast.online && broadcast.running === true)
const headTime = computed(() => (position.value === null ? '' : schedule.timeText(position.value)))

/** Облачко на месте убранного ролика. */
const puff = refAutoReset<{ id: string; left: string; top: string } | null>(null, PUFF_MS)

async function dragOut(id: string, { x, y }: { x: number; y: number }) {
    if (!(await together.removeSelected()) || !scroller.value) return
    const { left, top } = scroller.value.getBoundingClientRect()

    puff.value = { id, left: `${x - left}px`, top: `${y - top}px` }
}

/** Какими станут дни, если ролик станет таким. */
function replaced(next: Clip): DayChange[] {
    const date = schedule.dateOf(next.id)

    return schedule.cut(
        schedule.clipsOf(date).map((item) => (item.id === next.id ? next : item)),
        date,
    )
}

/** Показывает, куда поедут элементы, если ролик станет таким. */
function showFollowed(next: Clip) {
    layerDrag.preview(schedule.followed(replaced(next)))
}

function trim(clip: Clip, edge: ClipEdge, shift: number): ClipDraft {
    const next = schedule.snappedTrim(clip, edge, edgeTime(clip, edge) + shift, tolerance.value)
    showFollowed(next)
    const at = edge === 'start' ? next.in : Math.max(next.in, next.out - LAST_FRAME)

    return { id: clip.id, start: next.start, duration: next.duration, edge, at }
}

/** Ролик, который несут: он сам или копия прошедшего. */
let carried: Carried | null = null

/** Можно ли взять ролик. Нет — сообщает почему. */
function take(clip: Clip): boolean {
    const date = schedule.dateOf(clip.id)
    const allowed = together.isPast(clip.id)
        ? schedule.checkEdit(undefined, broadcast.today!)
        : schedule.checkRemove(clip, date)

    carried = allowed ? schedule.take(clip, date) : null
    return allowed
}

const {
    draft,
    start: startClipDrag,
    cancel: cancelClipDrag,
} = useClipDrag(view, {
    allowed: (clip, action) => {
        carried = null
        if (action !== 'move') return schedule.checkRemove(clip, schedule.dateOf(clip.id))
        return together.isGroup.value ? together.check() : take(clip)
    },
    move: (clip, shift) => {
        const { id, duration } = clip

        if (together.isGroup.value) {
            const plan = together.planFor(clip, clip.start + shift, tolerance.value)

            together.plan.value = plan
            layerDrag.preview(plan?.all ?? null)
            return { id, start: clip.start + (plan?.shift ?? 0), duration }
        }
        const date = schedule.dateOf(id)
        const wanted = clip.start + shift
        const onAir = !carried?.fresh && schedule.isLocked(clip, date)
        // Прямой эфир можно только вынести вверх.
        if (!carried || (onAir && clip.kind !== 'clip')) return { id, start: clip.start, duration }
        if (onAir) {
            layerDrag.preview(null)
            return { id, start: schedule.snappedAirStart(clip, wanted, tolerance.value, date), duration, air: 'seek' }
        }
        const from = carried.clip.start
        const landing = schedule.landing(carried, from + shift, tolerance.value)

        layerDrag.preview(typeof landing === 'string' || landing.air ? null : landing.layers)
        // Копия, которой некуда лечь, остаётся под указателем, а сам ролик — на своём месте.
        return draftOf(carried, landing, carried.fresh ? from + shift : from)
    },
    resize: (clip, shift) => {
        const wanted = Math.round((clip.duration + shift) / RESIZE_STEP) * RESIZE_STEP
        const duration = schedule.lengthFor(clip, wanted)

        showFollowed(resizeLive(clip, duration))
        return { id: clip.id, start: clip.start, duration }
    },
    trimStart: (clip, shift) => trim(clip, 'start', shift),
    trimEnd: (clip, shift) => trim(clip, 'end', shift),
    drop: (change, action) => {
        const { id, start, duration, edge, out, air } = change

        if (out) void dragOut(id, out)
        else if (action === 'move' && together.isGroup.value) dropGroup(id, start)
        else if (air === 'seek') void seek(change)
        else if (action === 'move') void lay(change)
        else if (edge) schedule.trim(id, edge, edge === 'start' ? start : start + duration)
        else schedule.resize(id, duration)
    },
    // Выбранные элементы выносом не удаляются, а с ними и ролики. Прошедшее не удаляется вовсе.
    isOut: (clientY) =>
        !together.isMixed.value && !together.hasPast() && clientY < (section.value?.getBoundingClientRect().top ?? 0),
})

function draftOf(item: Carried, landing: Landing | string, otherwise: number): ClipDraft {
    const { id, duration } = item.clip
    if (typeof landing === 'string') return { id, start: otherwise, duration, carried: item, landing }
    const { clip, air } = landing

    return { id, start: clip.start, duration: clip.duration, air, carried: item, landing }
}

function dropGroup(id: string, start: number) {
    const clip = findClip(id)

    if (clip) void together.moveTo(clip, start)
}

watch(
    draft,
    (change) => {
        if (change) return
        together.plan.value = null
        layerDrag.preview(null)
    },
    { flush: 'sync' },
)

/** Ролик, который отпустили в эфире: пока вопрос на экране, он стоит на новом месте. */
const asked = shallowRef<ClipDraft | null>(null)
const shownDraft = computed(() => draft.value ?? asked.value)

async function seek({ id, start, duration }: ClipDraft) {
    const date = schedule.dateOf(id)
    const clip = findClip(id)
    if (!clip || (start === clip.start && schedule.airRange(clip, date))) return

    asked.value = { id, start, duration, air: 'seek' }
    await schedule.seek(id, () => schedule.airPlace(clip, start), date)
    asked.value = null
}

/** Кладёт то, что несли. Пока сервер или человек отвечает, оно видно на новом месте. */
async function lay(change: ClipDraft) {
    const { carried: item, landing } = change
    if (!item || landing === undefined) return

    asked.value = change
    await schedule.put(item, landing)
    if (asked.value?.id === change.id) asked.value = null
}

function airText(clip: Clip, start: number, air: AirMove) {
    if (air === 'start') return 'С начала, сейчас'
    return `${air === 'seek' ? 'Эфир' : 'Начнётся'} с ${timer(schedule.airPlace(clip, start))}`
}

const shorten = (name: string) => (name.length > NAME_LETTERS ? `${name.slice(0, NAME_LETTERS).trimEnd()}…` : name)

/** Подпись места: когда начнётся, что заменит и где его оборвут. */
function placeText(item: Carried, landing: Landing | string) {
    if (typeof landing === 'string') return landing
    const { clip, clips, air } = landing
    const time = air ? airText(item.clip, clip.start, air) : schedule.timeText(clip.start)
    const instead = landing.replaced ? `, вместо «${shorten(landing.replaced.name)}»` : ''
    const cut = schedule.cutText(item.clip, clip, clips)

    return `${time}${instead}${cut && `. ${cut}`}`
}

/** Клип, который тащат. */
const draftClip = computed(() => shownDraft.value?.carried?.clip ?? findClip(shownDraft.value?.id))
/** День, от которого считается его время. */
const draftDate = computed(() => {
    const { value: change } = shownDraft
    if (!change) return ''
    return change.carried ? (broadcast.today ?? '') : schedule.dateOf(change.id)
})
/** Какими станут дни, если отпустить то, что тащат. */
const preview = computed(() => {
    if (together.plan.value) return together.plan.value.days
    const change = shownDraft.value
    const clip = draftClip.value
    const landing = dropPlace.value?.landing ?? change?.landing
    if (landing) return typeof landing === 'string' ? NO_CHANGE : landing.days
    if (!change || !clip) return NO_CHANGE
    const { start, duration, air } = change
    if (air) return schedule.cut(placeOnAir(schedule.clipsOf(draftDate.value), clip, start), draftDate.value)

    return replaced({ ...clip, start, duration, out: clip.in + duration })
})
/** Ролики, которые тащат. У того, что в эфире с прошлого дня, вышедшая часть при перемотке отделяется. */
const draggedIds = computed(() => {
    const { value: change } = shownDraft
    if (!change) return NO_CLIPS
    // Группа упёрлась — прошедший ролик не поднят, он на своём месте.
    const own = together.isPast(change.id) ? [] : [change.id]
    const ids = together.plan.value?.clips ?? own

    return new Set(ids.flatMap((id) => [id, ...(schedule.wholes.get(id)?.parts ?? []).map((part) => part.id)]))
})
const headX = computed(() =>
    broadcast.today && position.value !== null && view.ribbon.value.count
        ? view.xOf({ date: broadcast.today, seconds: position.value })
        : null,
)
const days = computed(() => {
    const dayWidth = broadcast.dayLength * pixels.value

    return view.drawn.value.map((date) => {
        const x = view.xOf({ date, seconds: 0 })
        const start = x / pixels.value
        const { from, to } = view.range.value
        const left = Math.max(0, view.scrollLeft.value - x)
        const right = Math.min(dayWidth, view.scrollLeft.value + view.width.value - x)

        return {
            date,
            place: { left: `${x}px` },
            range: { from: from - start, to: to - start },
            seen: { left, width: Math.max(0, right - left) },
            headX: headX.value === null ? null : headX.value - x,
        }
    })
})
/** С какой стороны осталось «сейчас», если его не видно. */
const away = computed(() => {
    if (headX.value === null) return null
    const x = headX.value - view.scrollLeft.value

    return x < 0 ? 'left' : x > view.width.value ? 'right' : null
})

// Замок

/** Только что пробовали править под замком: подсвечиваем его и пишем причину. */
const lockHint = refAutoReset(false, LOCK_HINT_MS)
const lockTitle = computed(() => {
    if (!schedule.canWrite) return schedule.editHint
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
        layerDrag.cancel()
        leaveDrop()
    },
)

// В полночь ролик в эфире переходит в новый день, и его время считается уже от него.
watch(
    () => broadcast.today,
    () => {
        cancelClipDrag()
        if (schedule.selectedClip !== null) schedule.selectedDate = schedule.dateOf(schedule.selectedClip)
    },
)

// Прокрутка и масштаб

function showNow() {
    if (!broadcast.today || position.value === null) return
    void view.show({ date: broadcast.today, seconds: position.value })
    scroller.value?.focus({ preventScroll: true })
}

/** Ролик убирают из выбранных. */
let unselecting = false

watch(
    () => schedule.selectedClip,
    () => {
        const { clip, selectedDate } = schedule
        if (!clip || !selectedDate || draft.value || unselecting) return
        const middle = clip.start + Math.min(clip.duration, view.width.value / pixels.value) / 2

        if (!view.isVisible({ date: selectedDate, seconds: middle }))
            void view.show({ date: selectedDate, seconds: clip.start })
    },
    { flush: 'post' },
)
watch(
    () => schedule.revealed,
    (place) => {
        if (!place) return
        const point = { date: place.date, seconds: place.start }

        if (!view.isVisible(point)) void view.show(point)
    },
    { flush: 'post' },
)

/** Точка, которая при смене масштаба остаётся на месте: маркер, выбранный клип, линия «сейчас» или середина экрана. Секунды ленты. */
function anchor() {
    const { clip, marker: place, selectedDate } = schedule
    const { today } = broadcast
    const points = [
        place,
        clip && selectedDate && { date: selectedDate, seconds: clip.start },
        today && position.value !== null && { date: today, seconds: position.value },
    ]
    const seen = points.find((point) => point && view.isVisible(point))

    if (seen) return view.xOf(seen) / pixels.value
    return (view.scrollLeft.value + view.width.value / 2) / pixels.value
}

function zoomBySlider(event: Event) {
    void view.zoom(sliderToScale(Number((event.target as HTMLInputElement).value)), anchor())
}

usePinch(scroller, view, (touch) => {
    if (marker.held.value || drag.item) return false
    if (!touch && (shownDraft.value || layerDrag.action.value)) return false
    // Второй палец — это жест: то, что успел сдвинуть первый, возвращается.
    cancelClipDrag()
    layerDrag.cancel()
    return true
})

/** Раскрывает пачку роликов: приближает её вокруг указателя. */
function openPack(pack: HTMLElement, clientX: number) {
    const { left, right, width } = pack.getBoundingClientRect()
    const count = Number(pack.dataset.count)
    const next = Math.max(scale.value * 2, (PACK_CLIP_WIDTH * count * scale.value) / width)

    void view.zoom(clampScale(next), view.timeAt(clientX ? Math.min(Math.max(clientX, left), right) : left))
}

// Ролик из «Медиа»

interface DropPlace {
    date: string
    media: ClipSource
    start: number
    duration: number
    carried: Carried
    landing: Landing
}

const dropPlace = shallowRef<DropPlace | null>(null)
/** Ролик, который несут из «Медиа»: пока его держат, он один и тот же. */
let brought: { media: ClipSource; carried: Carried } | null = null

function placeFor(item: DragItem, { clientX }: DropPoint): DropPlace | null {
    if (item.type === 'folder' || !schedule.canEdit || item.clip.duration <= 0) return null
    // Над столбцом названий ролик встаёт к левому краю ленты.
    const { date, seconds } = view.pointAt(Math.max(clientX, view.viewLeft()))
    const { today, dayLength } = broadcast
    if (!schedule.days[date] || !today) return null
    if (brought?.media !== item.clip)
        brought = { media: item.clip, carried: { clip: createClip(item.clip, 0), fresh: true, layers: [] } }
    const { carried: own } = brought
    const wanted = seconds + daysBetween(today, date) * dayLength
    const landing = schedule.landing(own, wanted, tolerance.value)
    if (typeof landing === 'string') return null
    const { clip, date: home } = startDay(landing.clip, today, dayLength)

    return { date: home, media: item.clip, start: clip.start, duration: clip.duration, carried: own, landing }
}

function leaveDrop() {
    if (dropPlace.value) layerDrag.preview(null)
    dropPlace.value = null
    view.stopEdgeScroll()
}

useDropTarget('timeline', {
    over: (item, point) => {
        if (item.type !== 'folder' && ui.timelineLocked)
            return schedule.checkEdit(undefined, view.pointAt(point.clientX).date)
        dropPlace.value = placeFor(item, point)
        layerDrag.preview(!dropPlace.value || dropPlace.value.landing.air ? null : dropPlace.value.landing.layers)
        if (item.type !== 'folder') view.edgeScroll(point.clientX, refreshDrag)
        return dropPlace.value !== null
    },
    leave: leaveDrop,
    drop: (item, point) => {
        const place = placeFor(item, point)

        brought = null
        if (place) void lay(draftOf(place.carried, place.landing, 0))
    },
})

/** Прошедшую заставку менять поздно, и она перестаёт быть выбранной. */
const shownGap = computed(() => {
    const { gap, selectedDate } = schedule
    if (!gap || !selectedDate) return null

    return schedule.isOnAir(gap, selectedDate) || !schedule.isLocked(gap, selectedDate) ? gap : null
})

const labelRoom = (text: string) => Math.max(LABEL_ROOM, text.length * LETTER_ROOM)

function labelOf(
    { start, carried: item, landing }: Pick<ClipDraft, 'start' | 'carried' | 'landing'>,
    clip: Clip | undefined,
    air: AirMove | undefined,
) {
    if (item && landing !== undefined) return placeText(item, landing)
    return air && clip ? airText(clip, start, air) : schedule.timeText(start)
}

/** Начало клипа, который тащат: на узком клипе подписи не видно. */
const dragged = computed(() => {
    const change = shownDraft.value
    const place = dropPlace.value ?? (change && !change.edge && change.lift === undefined ? change : null)
    if (!place) return null
    const clip = draftClip.value
    const air = dropPlace.value ? dropPlace.value.landing.air : change?.air
    const text = labelOf(place, clip, air)
    if (air) return { x: headX.value ?? 0, text, air: true }
    const x = view.xOf({ date: dropPlace.value?.date ?? draftDate.value, seconds: place.start })

    return { x: Math.min(x, view.scrollLeft.value + view.width.value - labelRoom(text)), text, air: false }
})
/** Клип, который тащат мышью: его копия идёт за указателем поверх дорожки и панелей. */
const lifted = computed(() => {
    const change = draft.value
    const clip = draftClip.value
    if (change?.lift === undefined || !clip) return null
    const { start, duration, lift, out, air } = change
    const day = view.xOf({ date: draftDate.value, seconds: 0 }) - view.scrollLeft.value
    const text = out ? TEXTS.remove : labelOf(change, clip, air)
    const room = labelRoom(text)
    const block: Block = { key: 'lifted', segment: clip, start, duration, state: 'future', count: 1 }

    return {
        block,
        out: out !== undefined,
        air: air !== undefined && !out,
        day: `${day}px`,
        top: `calc(var(--row) * ${layers.tracks.length} - ${view.scrollTop.value + lift}px)`,
        label:
            air && !out
                ? `clamp(${room / 2}px, ${(headX.value ?? 0) - view.scrollLeft.value}px, 100% - ${room / 2}px)`
                : `${Math.max(0, Math.min(day + start * pixels.value, view.width.value - room))}px`,
        text,
    }
})
/** Какой вид у указателя, пока тянут. */
const dragKind = computed(() => {
    const { action, copies } = layerDrag
    if (together.plan.value?.copied || draft.value?.carried?.fresh || (action.value && copies.value.length))
        return 'copy'
    if (marker.dragging.value || lifted.value || together.plan.value || action.value === 'move') return 'move'
    return draft.value || action.value ? 'edge' : undefined
})
/** Жёлтые линии: маркер и время под мышью. */
const markerLine = computed(() => (schedule.marker ? lineAt(schedule.marker) : null))
const hoverLine = computed(() => {
    if (draft.value || drag.item || !marker.hover.value) return null
    return lineAt(marker.hover.value)
})

function lineAt(point: RibbonPoint) {
    const x = view.xOf(point)
    const time = schedule.markerText(point.seconds)
    if (x < 0 || x > view.length.value) return null

    return {
        x: `${x}px`,
        time,
        seconds: point.seconds,
        label: `${dayName(point.date, broadcast.today ?? '')}, ${time}`,
    }
}
/** Край ролика, который тянут: где он теперь, какой стала длина и какой кадр файла под ним. */
const trimming = computed(() => {
    const change = draft.value
    const clip = change?.edge && findClip(change.id)
    if (!change?.edge || !clip) return null
    const time = change.start + (change.edge === 'end' ? change.duration : 0)

    return {
        x: view.xOf({ date: draftDate.value, seconds: time }),
        text: `${clockText(broadcast.dayStart + time)}, длина ${timer(change.duration)}`,
        file: { path: clip.source },
        seconds: change.at ?? 0,
    }
})

// Клипы: указатель и клавиатура

const targetOf = (event: Event) =>
    (event.target as HTMLElement).closest<HTMLElement>('[data-id], [data-pack], [data-gap]')
const dateOf = (target: HTMLElement) => target.closest<HTMLElement>('[data-day]')!.dataset.day!

function findClip(id: string | undefined) {
    return id ? schedule.clipsOf(schedule.dateOf(id)).find((clip) => clip.id === id) : undefined
}

/** Чем нажали: палец ставит маркер, только если не прокручивал. */
let pressedBy = ''

function press(event: PointerEvent) {
    if (event.button !== 0 || !event.isPrimary || (event.target as HTMLElement).closest('button, .rows, .corner'))
        return
    if (marker.onScrollbar(event)) return
    pressedBy = event.pointerType
    if ((event.target as HTMLElement).closest('.mk')) return marker.grab(event, true)
    const target = targetOf(event)
    const clip = findClip(target?.dataset.id)

    // Полоса «Эфир» — тоже нажатие мимо карточки: её правки сохраняются.
    layers.closePicker()
    const saves = layers.card && !layers.uploading && (event.target as HTMLElement).closest('.lane')

    if (saves && !layers.closeCard()) return
    const mod = withMod(event)

    if (clip && mod) {
        const chosen = schedule.selectedClips.includes(clip.id)

        together.join(() => schedule.toggleClip(clip.id))
        if (chosen) {
            // Главным стал другой ролик, но показывать его не просили.
            unselecting = true
            void nextTick(() => (unselecting = false))
            return
        }
        return startClipDrag(event, clip, 'move', () => {})
    }
    const action = ((event.target as HTMLElement).dataset.grip ?? 'move') as ClipAction

    // Выбранное вместе остаётся выбранным, пока не ясно, тащат его или просто нажали.
    if (clip && action === 'move' && schedule.selectedClips.includes(clip.id)) {
        return grabClip(event, clip, action, () => {
            together.clear()
            schedule.selectClip(clip.id)
            marker.set(event.clientX)
        })
    }
    if (!layers.card) layers.select([])
    if (target?.dataset.gap !== undefined) schedule.selectGap(Number(target.dataset.gap), dateOf(target))
    else schedule.selectClip(clip?.id ?? null)
    if (!clip) {
        if (event.pointerType !== 'touch' && !target?.dataset.pack) marker.grab(event, false)
        return
    }
    grabClip(event, clip, action, () => marker.set(event.clientX))
}

function grabClip(event: PointerEvent, clip: Clip, action: ClipAction, tap: () => void) {
    const locked = !schedule.canEdit || schedule.isLocked(clip, schedule.dateOf(clip.id))

    // Палец по закрытому клипу прокручивает таймлайн. Край у него есть, только если ролик в эфире можно сократить.
    if (event.pointerType === 'touch' && locked && action === 'move') return
    startClipDrag(event, clip, action, tap)
}

/** Взялись за элемент, вместе с которым выбраны ролики: прилипает последний выбранный ролик. */
function grabByLayer(event: PointerEvent, tap: () => void) {
    const clip = findClip(schedule.selectedClips[0])

    if (clip) startClipDrag(event, clip, 'move', tap, { lifted: false })
}

function click(event: MouseEvent) {
    const target = targetOf(event)
    if ((event.target as HTMLElement).closest('.rows, .corner')) return

    if (target?.dataset.pack) openPack(target, event.clientX)
    else if (pressedBy === 'touch' && !(event.target as HTMLElement).closest('button, .mk')) marker.set(event.clientX)
}

async function moveByKey(clip: Clip, shift: number) {
    const moved = together.isGroup.value
        ? await together.moveTo(clip, clip.start + shift)
        : schedule.move(clip.id, clip.start + shift) !== null
    if (!moved) return
    await nextTick()
    const now = findClip(clip.id)

    if (!now) return
    const point = { date: schedule.dateOf(now.id), seconds: now.start }

    if (!view.isVisible(point)) void view.show(point)
}

function pressKey(event: KeyboardEvent) {
    const target = targetOf(event)
    const { key } = event

    if (event.metaKey || event.ctrlKey || event.altKey) return
    if (key === 'Escape') {
        // Перетаскивание отменяет свой обработчик, выбор и маркер остаются.
        if (draft.value || marker.held.value || layers.card || layers.picker) return
        schedule.selectClip(null)
        if ((event.target as HTMLElement).closest('.mk')) scroller.value?.focus({ preventScroll: true })
        schedule.marker = null
        return
    }
    if ((event.target as HTMLElement).closest('.mk') && (key === 'ArrowLeft' || key === 'ArrowRight')) {
        event.preventDefault()
        marker.step(key === 'ArrowLeft' ? -MARKER_KEY_STEP : MARKER_KEY_STEP)
        return
    }
    if (target && (key === 'Enter' || key === ' ')) {
        event.preventDefault()
        if (target.dataset.pack) openPack(target, 0)
        else {
            const { gap, id } = target.dataset
            const start = gap === undefined ? findClip(id)?.start : Number(gap)

            if (gap !== undefined) schedule.selectGap(Number(gap), dateOf(target))
            else schedule.selectClip(id ?? null)
            if (start !== undefined) schedule.marker = { date: dateOf(target), seconds: Math.max(0, start) }
        }
        return
    }
    const { clip } = schedule
    if (!clip) return
    if (key === 'Delete' || key === 'Backspace') {
        // Когда выбраны и элементы, отвечает TimelineTracks.
        if (layers.selected.length) return
        event.preventDefault()
        void together.removeSelected()
        scroller.value?.focus({ preventScroll: true })
    } else if (key === 'ArrowLeft' || key === 'ArrowRight') {
        event.preventDefault()
        void moveByKey(clip, key === 'ArrowLeft' ? -KEY_STEP : KEY_STEP)
    }
}

useEventListener(window, 'keydown', (event: KeyboardEvent) => {
    if (!(event.metaKey || event.ctrlKey) || event.altKey || event.code !== 'KeyZ') return
    if (ui.question || layers.card || (event.target as HTMLElement).closest?.('input, textarea, dialog')) return
    event.preventDefault()
    void (event.shiftKey ? history.redo() : history.undo())
})
</script>
<template>
    <section ref="section" class="tl" aria-label="Таймлайн" :data-drag="dragKind">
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
                :disabled="!history.canUndo || !schedule.canEdit || layers.card !== null"
                @click="history.undo()"
            >
                <PultIcon name="undo" />
            </button>
            <button type="button" class="ic" aria-label="День раньше" :disabled="!schedule.date" @click="view.step(-1)">
                <PultIcon name="caretLeft" />
            </button>
            <b class="dn" aria-live="polite">{{ schedule.title }}</b>
            <button
                type="button"
                class="ic"
                aria-label="День позже"
                :title="forwardTitle"
                :disabled="!canGoForward"
                @click="view.step(1)"
            >
                <PultIcon name="caretRight" />
            </button>
            <TimelineEdit
                v-if="schedule.clip && schedule.selectedDate && !together.isGroup.value"
                :key="`${schedule.selectedDate} ${schedule.clip.id}`"
                :clip="schedule.clip"
                :date="schedule.selectedDate"
            />
            <TimelineFiller
                v-else-if="shownGap && schedule.selectedDate"
                :key="`${schedule.selectedDate} ${shownGap.start}`"
                :gap="shownGap"
                :date="schedule.selectedDate"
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
        <p v-if="layers.blockHint && layers.tracks.length" class="nogr" role="status">
            {{ layers.blockHint }}
            <RouterLink
                v-if="broadcast.canControl"
                class="pbtn"
                :to="{ path: '/configure/general', query: { channel: broadcast.channel } }"
                >Открыть настройки</RouterLink
            >
        </p>
        <div
            class="scw"
            :class="{ many: layers.tracks.length > 0 }"
            :style="{ '--count': layers.tracks.length, '--seen': `${view.height.value}px` }"
        >
            <button
                v-if="away"
                type="button"
                class="nowb num"
                :class="{ r: away === 'right', no: !live }"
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
                aria-label="Таймлайн по дням"
                @pointerdown="press"
                @pointermove="marker.follow"
                @pointerleave="marker.leave"
                @click="click"
                @keydown="pressKey"
            >
                <div class="tk" :style="{ '--length': `${view.length.value}px` }">
                    <!-- Линии и подписи времени: на месте, когда слои листают вверх и вниз. -->
                    <div class="over">
                        <div v-if="headX !== null" class="ph" :class="{ no: !live }" :style="{ left: `${headX}px` }">
                            <b class="num">{{ live ? `LIVE ${headTime}` : headTime }}</b>
                        </div>
                        <div v-if="hoverLine" class="hv" aria-hidden="true" :style="{ left: hoverLine.x }">
                            <b class="num">{{ hoverLine.time }}</b>
                        </div>
                        <div v-if="markerLine" class="ml" :style="{ left: markerLine.x }">
                            <b
                                class="mk num"
                                role="slider"
                                tabindex="0"
                                aria-label="Маркер: место для нового ролика"
                                aria-valuemin="0"
                                :aria-valuemax="broadcast.dayLength"
                                :aria-valuenow="markerLine.seconds"
                                :aria-valuetext="markerLine.label"
                            >
                                {{ markerLine.time }}
                            </b>
                            <i class="mk" />
                        </div>
                        <b
                            v-if="dragged"
                            class="at num"
                            :class="{ mid: dragged.air }"
                            :style="{ left: `${dragged.x}px` }"
                        >
                            {{ dragged.text }}
                        </b>
                    </div>
                    <TimelineDay
                        v-for="day in days"
                        :key="day.date"
                        :date="day.date"
                        :range="day.range"
                        :scale="scale"
                        :pixels="pixels"
                        :seen="day.seen"
                        :view-width="view.width.value"
                        :head-x="day.headX"
                        :preview="preview"
                        :dragged="draggedIds"
                        :lifted="draft?.lift !== undefined"
                        :drop="day.date === dropPlace?.date ? dropPlace : null"
                        :style="day.place"
                    />
                    <TimelineTracks
                        :view="view"
                        :drag="layerDrag"
                        :together="together"
                        :head-x="headX"
                        @grab="grabByLayer"
                    />
                </div>
            </div>
            <div
                v-if="trimming"
                class="edge"
                :style="{ '--x': `calc(var(--names) + ${trimming.x - view.scrollLeft.value}px)` }"
            >
                <HoverFrame :file="trimming.file" :seconds="trimming.seconds" />
                <b class="at num">{{ trimming.text }}</b>
            </div>
            <div v-if="lifted" class="lift" :class="{ out: lifted.out }" :style="{ top: lifted.top }">
                <div class="lane" :style="{ left: lifted.day }">
                    <TimelineClip
                        :block="lifted.block"
                        :pixels="pixels"
                        :day-start="broadcast.dayStart"
                        filler=""
                        passive
                    />
                </div>
                <b class="at num" :class="{ mid: lifted.air }" :style="{ left: lifted.label }">{{ lifted.text }}</b>
            </div>
            <i v-if="puff" :key="puff.id" class="puff" :style="{ left: puff.left, top: puff.top }" />
            <div v-if="!days.length" class="drop" role="status">
                <span>Загружаем расписание…</span>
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
    /* Над линией «сейчас», чтобы не закрыть её время. */
    .at.mid {
        transform: translateX(-50%);
    }
    .lift .at.mid {
        top: -25px;
    }
    /* Время маркера внизу, под дорожкой: наверху его закрывала бы отметка LIVE. */
    .hv,
    .ml {
        position: absolute;
        top: 0;
        bottom: 2px;
        z-index: 7;
        width: 2px;
        margin-left: -1px;
        background: var(--sel);
        pointer-events: none;
    }
    .hv {
        z-index: 8;
        width: 1px;
        margin-left: 0;
    }
    .hv b,
    .ml b {
        position: absolute;
        bottom: 0;
        left: 50%;
        height: 21px;
        padding: 0 7px;
        border-radius: 5px;
        transform: translateX(-50%);
        background: var(--sel);
        color: #1d1700;
        font-size: 13px;
        font-weight: 600;
        line-height: 21px;
        white-space: nowrap;
    }
    .hv b {
        background: #1a1a1a;
        box-shadow: inset 0 0 0 1px var(--sel);
        color: var(--sel);
    }
    .mk {
        cursor: grab;
        pointer-events: auto;
        touch-action: none;
    }
    /* Над дорожкой маркер берут за линию на шкале, на самой дорожке нажатие достаётся ролику. */
    .ml i {
        position: absolute;
        top: 0;
        left: -7px;
        width: 16px;
        height: 40px;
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
    .lift {
        position: absolute;
        left: var(--names);
        z-index: 30;
        width: calc(100% - var(--names));
        height: 100%;
        /* Длинный ролик не вылезает за края таймлайна, а вверх уходит свободно. */
        overflow-x: clip;
        pointer-events: none;
    }
    .lift .lane {
        top: var(--ruler);
        bottom: auto;
    }
    .lift.out .clip {
        opacity: 0.45;
    }
    .puff {
        position: absolute;
        z-index: 30;
        width: 70px;
        height: 70px;
        margin: -35px;
        background:
            radial-gradient(circle at 35% 40%, #fff 0 18%, #0000 40%),
            radial-gradient(circle at 65% 45%, #eee 0 18%, #0000 42%),
            radial-gradient(circle at 50% 68%, #ddd 0 18%, #0000 42%);
        pointer-events: none;
        animation: puff 0.5s ease-out forwards;
    }
    @media (prefers-reduced-motion: reduce) {
        .puff {
            display: none;
        }
    }
    /* Подпись не уходит за край экрана вместе с краем ролика. */
    .edge .at {
        top: calc(100% + 10px);
        left: 50%;
        transform: translateX(-50%);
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
/* Указатель уходит с ролика и с его края, а вид должен остаться до отпускания. */
.pult:has(.tl[data-drag='move']) * {
    cursor: grabbing !important;
}
.pult:has(.tl[data-drag='copy']) * {
    cursor: copy !important;
}
.pult:has(.tl[data-drag='edge']) * {
    cursor: ew-resize !important;
}
@keyframes puff {
    from {
        transform: scale(0.4);
    }
    to {
        opacity: 0;
        transform: scale(1.7);
    }
}
</style>
