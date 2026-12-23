<script setup lang="ts">
import { useEventListener } from '@vueuse/core'
import { computed, nextTick, shallowRef, useTemplateRef, watch } from 'vue'

import { firstSpot, type Layer, layerPoint, type LayerLook, type LayerPlace, spotAt } from '../layers'
import PultIcon from '../PultIcon.vue'
import { useLayers } from '../stores/layers'
import { useSchedule } from '../stores/schedule'
import { usePultUi } from '../stores/ui'
import { placeAfterLive, timeToX } from '../tracks'
import type { LayerAction, useLayerDrag } from '../useLayerDrag'
import type { useRibbon } from '../useRibbon'
import { type useTogether, withMod } from '../useTogether'
import LayerMenu from './LayerMenu.vue'
import TrackLane from './TrackLane.vue'
import TrackName from './TrackName.vue'

const DOUBLE_TAP_MS = 400
/** Столько от края экрана до середины подписи у элемента, который тащат. */
const LABEL_ROOM = 40
const SPAN_LABEL_ROOM = 80
const NONE: readonly Layer[] = []
const STILL: ReadonlyMap<number, Layer> = new Map()

/** Слои над «Эфиром»: столбец названий, элементы, плюс под курсором и меню. */
const props = defineProps<{
    view: ReturnType<typeof useRibbon>
    drag: ReturnType<typeof useLayerDrag>
    together: ReturnType<typeof useTogether>
    /** Где линия «сейчас», пиксели ленты. */
    headX: number | null
}>()
/** Потянули элемент, вместе с которым выбраны ролики: их двигает таймлайн. */
const emit = defineEmits<{ grab: [event: PointerEvent, tap: () => void] }>()

const layers = useLayers()
const schedule = useSchedule()
const ui = usePultUi()
const root = useTemplateRef('root')

/** Место под мышью, куда встанет элемент. */
const hover = shallowRef<LayerPlace | null>(null)
const menu = shallowRef<{ place: LayerPlace; anchor: DOMRect; back: HTMLElement | null } | null>(null)
/** Чем нажали: палец ставит элемент, только если не прокручивал. */
let pressedBy = ''
let lastTap = { id: 0, at: 0 }

const byTrack = computed(() => {
    const result = new Map<number, Layer[]>()

    const { copies, dropped } = props.drag
    const left = layers.shown.filter(({ id }) => !dropped.value.has(id))

    for (const layer of [...left, ...copies.value].sort((a, b) => a.start - b.start)) {
        const row = result.get(layer.track)

        if (row) row.push(layer)
        else result.set(layer.track, [layer])
    }
    return result
})
const viewRight = computed(() => props.view.scrollLeft.value + props.view.width.value)
const past = computed(() => Math.min(props.view.length.value, Math.max(0, props.headX ?? 0)))
/** Что тащат в каждом слое. У остальных слоёв ничего не меняется, и они не перерисовываются. */
const movedBy = computed(() => {
    const { moved } = props.drag
    const result = new Map<number, ReadonlyMap<number, Layer>>()

    for (const [track, items] of moved.value.size ? byTrack.value : []) {
        const own = items.flatMap(({ id }) => {
            const layer = moved.value.get(id)

            return layer ? [[id, layer] as const] : []
        })

        if (own.length) result.set(track, new Map(own))
    }
    return result
})
const ghost = computed(() => {
    const chosen = props.drag.place.value ?? menu.value?.place ?? (layers.picker === 'replace' ? null : layers.picker)

    return chosen ? { ...chosen, open: true } : hover.value && { ...hover.value, open: false }
})
/** Кнопки стоят на том из выбранных, который нажали последним. */
const tools = computed(() => (layers.card ? null : (layers.selected.at(-1) ?? null)))
/** Какой по счёту сверху каждый слой. */
const rows = computed(() => new Map(layers.tracks.map(({ id }, index) => [id, index])))
const label = computed(() => {
    const { label: shown, action } = props.drag
    if (!shown.value) return null
    const { text, time, track } = shown.value
    const room = action.value === 'stretch' ? SPAN_LABEL_ROOM : LABEL_ROOM
    const x = timeToX(time, props.view.ribbon.value)
    const left = Math.max(props.view.scrollLeft.value + room, Math.min(x, viewRight.value - room))

    return { text, style: { '--x': `${left}px`, '--index': rows.value.get(track) ?? 0 } }
})
const lineLeft = computed(() => {
    const time = props.drag.line.value

    return time === null ? null : `${timeToX(time, props.view.ribbon.value)}px`
})
const addHint = computed(
    () => layers.editHint ?? (layers.loadError ? `Элементы не загружены: ${layers.loadError}` : undefined),
)

const laneOf = (track: number) => root.value?.querySelector<HTMLElement>(`[data-track="${track}"]`)
const scroller = () => root.value?.closest<HTMLElement>('.sc')

function find(target: EventTarget | null) {
    const element = target as HTMLElement
    const id = Number(element.closest<HTMLElement>('[data-layer]')?.dataset.layer)
    const track = Number(element.closest<HTMLElement>('[data-track]')?.dataset.track)

    return { layer: layers.shown.find((layer) => layer.id === id), track: track || null }
}

const spotUnder = (track: number, clientX: number) =>
    layers.limits && spotAt(layers.shown, track, props.drag.timeAt(clientX), layers.limits, schedule.spans)

// Мышь

function follow(event: PointerEvent) {
    const { layer, track } = find(event.target)
    const free =
        event.pointerType !== 'touch' &&
        !event.buttons &&
        !menu.value &&
        !layers.picker &&
        !layers.editHint &&
        !(event.target as HTMLElement).closest('button')
    const start = free && track !== null && !layer ? spotUnder(track, event.clientX) : null

    if (start === null) hover.value = null
    else if (hover.value?.start !== start || hover.value.track !== track) hover.value = { track: track!, start }
}

function press(event: PointerEvent) {
    if (layers.blockHint || event.button !== 0 || !event.isPrimary) return
    if ((event.target as HTMLElement).closest('button, input')) return
    const { layer, track } = find(event.target)
    if (track === null) return
    pressedBy = event.pointerType
    hover.value = null
    layers.closePicker()
    if (layer) return pressLayer(event, layer)
    if (withMod(event) || event.pointerType === 'touch') return
    const { clientX } = event

    props.drag.stretch(event, track, spotUnder(track, clientX), {
        done: (place) => void openMenu(place),
        tap: () => tapPlace(track, clientX),
    })
}

function pressLayer(event: PointerEvent, layer: Layer) {
    const { id } = layer
    const kind = ((event.target as HTMLElement).dataset.edge ?? 'move') as LayerAction
    const chosen = layers.selected.includes(id)
    const mod = withMod(event)
    // Нажали на другой элемент: правки карточки сохраняются, как по «Готово».
    if (layers.card && layers.card.layer.id !== id && !layers.closeCard()) return

    if (mod) {
        lastTap = { id: 0, at: 0 }
        const rest = layers.selected.filter((item) => item !== id)

        props.together.join(() => layers.select(chosen ? rest : [...rest, id]))
        if (chosen) return
    } else if (!chosen || kind !== 'move') selectOnly(id)
    else layers.select([...layers.selected.filter((item) => item !== id), id])

    const tap = () => mod || tapLayer(id, event.timeStamp)

    if (kind === 'move' && props.together.isMixed.value && !event.altKey) emit('grab', event, tap)
    else props.drag.grab(event, layer, kind, tap)
}

function selectOnly(id: number) {
    schedule.selectClip(null)
    layers.select([id])
}

/** Простое нажатие оставляет выбранным один элемент, второе подряд открывает карточку. */
function tapLayer(id: number, at: number) {
    const twice = lastTap.id === id && at - lastTap.at < DOUBLE_TAP_MS

    lastTap = { id, at }
    selectOnly(id)
    if (twice) layers.openCard(id)
}

/** Палец: нажатие приходит, только если таймлайн не прокручивали. */
function click(event: MouseEvent) {
    const { layer, track } = find(event.target)
    if (
        layers.blockHint ||
        pressedBy !== 'touch' ||
        layer ||
        track === null ||
        (event.target as HTMLElement).closest('button')
    )
        return
    tapPlace(track, event.clientX)
}

// Новый элемент

function tapPlace(track: number, clientX: number) {
    const start = spotUnder(track, clientX)
    if (!layers.closeCard()) return

    props.together.clear()
    if (start !== null && layers.checkEdit()) void openMenu({ track, start })
}

async function openMenu(place: LayerPlace, back: HTMLElement | null = null) {
    if (!layers.closeCard()) return
    const { track, start } = place

    props.together.clear()
    // Прокрутка закрывает меню, поэтому ждём, пока браузер сообщит о той, что уже была.
    await new Promise(requestAnimationFrame)
    hover.value = { track, start, end: place.end }
    await nextTick()
    const anchor = laneOf(track)?.querySelector('.place')?.getBoundingClientRect()

    hover.value = null
    if (anchor) menu.value = { place, anchor, back }
}

function closeMenu(byKey: boolean) {
    if (byKey) menu.value?.back?.focus({ preventScroll: true })
    menu.value = null
}

function choose(look: LayerLook | null) {
    const { limits } = layers
    const place = menu.value && limits && placeAfterLive(menu.value.place, limits)

    menu.value = null
    if (!place) return
    if (look) layers.create(place, look)
    else if (layers.closeCard()) layers.picker = place
}

/** Ввод на слое: меню на первом свободном месте. */
async function placeByKey(track: number, lane: HTMLElement) {
    const { limits } = layers
    if (!layers.checkEdit() || !limits) return
    const start = firstSpot(layers.shown, track, limits, schedule.spans)
    if (start === null) return ui.say('Здесь нет свободного места')
    const point = layerPoint(start)

    if (!props.view.isVisible(point)) await props.view.show(point, false)
    await openMenu({ track, start }, lane)
}

async function add() {
    layers.addTrack()
    await nextTick()
    props.view.scrollRows(0)
}

// Клавиши

function pressKey(event: KeyboardEvent) {
    const { layer, track } = find(event.target)
    const target = event.target as HTMLElement
    if (event.metaKey || event.ctrlKey || event.altKey || target.closest('button, input') || track === null) return
    if (layers.blockHint || (event.key !== 'Enter' && !(event.key === ' ' && layer))) return

    event.preventDefault()
    if (!layer) void placeByKey(track, target)
    else if (event.key === 'Enter') layers.openCard(layer.id)
    else if (!layers.card || layers.closeCard()) selectOnly(layer.id)
}

async function removeSelected() {
    if (await props.together.removeSelected()) scroller()?.focus({ preventScroll: true })
}

useEventListener(window, 'keydown', (event: KeyboardEvent) => {
    const { key, code, target } = event
    const typing = (target as HTMLElement).closest?.('input, textarea, select, dialog, [contenteditable]')
    if (layers.blockHint || event.defaultPrevented || ui.question || typing) return

    if (withMod(event) && code === 'KeyA' && !event.shiftKey && !event.altKey) {
        const here = layers.selected.length > 0 || scroller()?.contains(document.activeElement)
        if (!here || !layers.shown.length) return
        event.preventDefault()
        if (layers.closeCard()) layers.select(layers.shown.map(({ id }) => id))
        return
    }
    if ((event.metaKey || event.ctrlKey) && code === 'KeyD' && !event.shiftKey && !event.altKey) {
        if (!layers.selected.length) return
        // Иначе браузер добавит страницу в закладки.
        event.preventDefault()
        if (!event.repeat) layers.duplicate(layers.selected)
        return
    }
    if (event.metaKey || event.ctrlKey || event.altKey || !layers.selected.length) return
    if (key === 'Delete' || key === 'Backspace') {
        event.preventDefault()
        void removeSelected()
    } else if (key === 'Escape' && !layers.card && !layers.picker) props.together.clear()
})

/** Правку, которую отменили, показываем, даже если она за экраном. */
watch(
    () => layers.revealed,
    async (place) => {
        const layer = place && layers.shown.find(({ id }) => id === place.id)
        if (!layer) return
        await nextTick()
        const lane = laneOf(layer.track)
        const point = layerPoint(layer.start)

        if (lane) props.view.showRow(lane)
        if (!props.view.isVisible(point)) void props.view.show(point)
    },
    { flush: 'post' },
)
watch(
    () => layers.editHint,
    (hint) => {
        if (!hint) return
        menu.value = hover.value = null
        props.drag.cancel()
        if (layers.blockHint) layers.select([])
    },
)
</script>
<template>
    <div class="corner">
        <button
            type="button"
            class="add"
            aria-label="Добавить слой"
            :title="addHint ?? 'Добавить слой'"
            :disabled="addHint !== undefined && !layers.blockHint"
            :aria-disabled="addHint !== undefined"
            @click="add"
        >
            <PultIcon name="plus" />
        </button>
        <i />
    </div>
    <div
        ref="root"
        class="rows"
        :class="{ off: layers.blockHint }"
        @pointerdown="press"
        @pointermove="follow"
        @pointerleave="hover = null"
        @click="click"
        @keydown="pressKey"
    >
        <TrackLane
            v-for="track in layers.tracks"
            :key="track.id"
            :track="track"
            :items="byTrack.get(track.id) ?? NONE"
            :ribbon="view.ribbon.value"
            :range="view.range.value"
            :view-left="view.scrollLeft.value"
            :view-right="viewRight"
            :past="past"
            :moved="movedBy.get(track.id) ?? STILL"
            :rows="rows"
            :time-text="drag.timeText"
            :target="drag.targets.value.has(track.id)"
            :ghost="ghost?.track === track.id ? ghost : null"
            :tools="tools"
            @remove="removeSelected"
            @duplicate="layers.duplicate(layers.selected)"
        />
        <div class="track air">
            <div class="head"><TrackName :name="layers.mainTitle" @rename="layers.renameMain($event)" /></div>
        </div>
        <i v-if="lineLeft" class="snap" :style="{ '--x': lineLeft }" />
        <b v-if="label" class="tag num" :style="label.style">{{ label.text }}</b>
    </div>
    <LayerMenu v-if="menu" :anchor="menu.anchor" @choose="choose" @close="closeMenu" />
</template>
<style>
.pult .tl {
    /* Столбец всегда на виду: ради фокуса в нём ленту вбок не листаем. */
    .sc:has(.head :focus) {
        scroll-padding-left: 0;
    }
    /* Столбец названий. Закрывает ленту, когда её листают вбок. */
    .corner {
        position: sticky;
        top: 0;
        left: 0;
        z-index: 16;
        width: var(--names);
        height: 0;
    }
    .corner::before,
    .corner i {
        content: '';
        position: absolute;
        width: var(--names);
        height: var(--ruler);
        border-right: 2px solid #161616;
        background: #303030;
    }
    .corner .add {
        position: absolute;
        top: 4px;
        left: 6px;
        display: grid;
        place-items: center;
        width: calc(var(--names) - 14px);
        height: 32px;
        border-radius: 6px;
        background: #424242;
        color: #b8b8b8;
    }
    .corner .add::after {
        content: '';
        position: absolute;
        inset: -4px -6px;
    }
    .corner .add:hover:not(:disabled, [aria-disabled='true']) {
        background: #525252;
        color: #fff;
    }
    .corner svg {
        width: 18px;
        height: 18px;
        fill: currentColor;
    }
    /* Под названиями, напротив времени маркера. */
    .corner i {
        top: calc(var(--view) - var(--foot));
        height: var(--foot);
    }
    .rows {
        position: relative;
        padding: var(--ruler) 0 var(--foot);
        pointer-events: none;
    }
    .track {
        position: relative;
        height: var(--row);
        border-bottom: 2px solid #161616;
        pointer-events: auto;
    }
    /* Полосу «Эфир» рисуют дни, здесь только её название. */
    .track.air {
        height: var(--air);
        border: 0;
        pointer-events: none;
    }
    .head {
        position: sticky;
        left: 0;
        z-index: 14;
        display: flex;
        align-items: center;
        width: var(--names);
        /* Вместе с чертой под слоем, иначе в щель видна лента. */
        height: calc(100% + 2px);
        padding: 0 4px 0 8px;
        border-bottom: 2px solid #161616;
        border-right: 2px solid #161616;
        background: #303030;
        pointer-events: auto;
    }
    .air .head {
        height: 100%;
        border-bottom: 0;
    }
    .head:has(.rename) {
        z-index: 15;
    }
    .head .name {
        flex: 1;
        min-height: 36px;
        padding: 0 4px;
        border-radius: 5px;
        font-size: 14px;
        font-weight: 600;
        text-align: left;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        cursor: text;
    }
    .head .name:hover {
        background: #ffffff1a;
    }
    .head .rename {
        position: absolute;
        left: 6px;
        width: 190px;
        height: 32px;
        padding: 0 6px;
        border: 1px solid var(--sel);
        border-radius: 5px;
        background: #111;
        font-size: 14px;
        font-weight: 600;
        user-select: text;
    }
    .head .x {
        display: grid;
        flex: none;
        place-items: center;
        width: 28px;
        height: 36px;
        border-radius: 5px;
        color: var(--muted);
    }
    .head .x:hover:not(:disabled) {
        background: #ffffff1a;
        color: #fff;
    }
    .head .x svg,
    .strip-lane .tools svg {
        width: 17px;
        height: 17px;
        fill: currentColor;
    }
    @media (hover: hover) {
        .head:not(:hover, :focus-within) .x,
        .head:has(.rename) .x {
            display: none;
        }
    }
    @media (hover: none) {
        .head .name {
            font-size: 13px;
        }
    }
    .strip-lane {
        position: absolute;
        inset: 0 0 0 var(--names);
        background: #ffffff08;
        cursor: pointer;
    }
    .strip-lane:focus-visible {
        outline-offset: -2px;
    }
    .strip-lane.lock {
        cursor: default;
    }
    .strip-lane.target {
        background: #f5c5181f;
    }
    .strip-lane > .past {
        position: absolute;
        inset: 0 auto 0 0;
        background: #0006;
        pointer-events: none;
    }
    .item {
        position: absolute;
        top: 2px;
        bottom: 2px;
        z-index: 2;
        display: flex;
        align-items: center;
        border-radius: 5px;
        transform: translateY(calc(var(--drop) * var(--row)));
        color: #fff;
        font-size: 13px;
        cursor: grab;
        touch-action: none;
        user-select: none;
    }
    .item[data-kind='graphic'] {
        background: #8a6a00;
    }
    .item[data-kind='text'] {
        background: #6a3fb5;
    }
    .item[data-kind='shape'] {
        background: #0f766e;
    }
    .item span {
        /* Видна и у длинного элемента, начало которого за экраном. */
        position: sticky;
        left: var(--names);
        padding: 0 12px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        pointer-events: none;
    }
    .item.lock {
        cursor: default;
        touch-action: auto;
    }
    .item.old:not(.lock) {
        cursor: copy;
    }
    .item.old {
        filter: brightness(0.62);
        touch-action: auto;
    }
    .item.sel {
        z-index: 3;
        box-shadow: inset 0 0 0 3px var(--sel);
    }
    .item.drag {
        z-index: 5;
        cursor: grabbing;
    }
    /* Зона захвата: `--in` внутри элемента, `--out` снаружи. */
    .edge-grip {
        position: absolute;
        inset: 0 auto 0 calc(-1 * var(--out));
        z-index: 1;
        width: calc(var(--in) + var(--out));
        cursor: ew-resize;
        touch-action: none;
    }
    .edge-grip.end {
        inset: 0 calc(-1 * var(--out)) 0 auto;
    }
    /* Пальцем рядом с узким элементом прокручивают ленту, поэтому наружу зоны выходят только у выбранного. */
    @media (hover: none) {
        .item:not(.sel) .edge-grip {
            --out: 0px !important;
        }
    }
    .item:hover .edge-grip::after,
    .item.sel .edge-grip::after {
        content: '';
        position: absolute;
        /* Внутри элемента, а сколько не поместилось — сразу за его краем. */
        --bar: min(6px, var(--in) + var(--out));
        --side: calc(var(--out) + min(6px, var(--in)) - var(--bar));
        inset: 0 auto 0 var(--side);
        width: var(--bar);
        border-radius: 5px 0 0 5px;
        background: var(--sel);
    }
    .item .edge-grip.end::after {
        inset: 0 var(--side) 0 auto;
        border-radius: 0 5px 5px 0;
    }
    .strip-lane .tools {
        position: absolute;
        top: 8px;
        z-index: 4;
        display: flex;
        gap: 4px;
    }
    .strip-lane .tools button {
        position: relative;
        display: grid;
        place-items: center;
        width: 26px;
        height: 26px;
        border-radius: 5px;
        background: #000000b8;
        color: #fff;
    }
    /* По бокам не шире самой кнопки: рядом край элемента, за который тянут. */
    .strip-lane .tools button::after {
        content: '';
        position: absolute;
        inset: -8px 0;
    }
    .strip-lane .tools button:hover:not(:disabled) {
        background: #1f66c1;
    }
    .strip-lane .tools .bin:hover:not(:disabled) {
        background: #b3202c;
    }
    .place {
        position: absolute;
        top: 0;
        bottom: 0;
        z-index: 4;
        display: grid;
        place-items: center;
        border: 2px dashed var(--sel);
        border-radius: 6px;
        background: #f5c51826;
        color: var(--sel);
        pointer-events: none;
    }
    .place svg {
        width: 18px;
        height: 18px;
        max-width: 100%;
        fill: currentColor;
    }
    .place.open {
        background: var(--sel);
        color: #1d1700;
    }
    .place span {
        position: absolute;
        left: calc(100% + 6px);
        padding: 3px 7px;
        border-radius: 5px;
        background: #1a1a1a;
        font-size: 13px;
        font-weight: 600;
        white-space: nowrap;
    }
    .place span.flip {
        right: calc(100% + 6px);
        left: auto;
    }
    /* Край прилип: линия через все слои. */
    .snap {
        position: absolute;
        inset: var(--ruler) auto var(--foot) calc(var(--names) + var(--x));
        z-index: 12;
        width: 1px;
        background: var(--sel);
        pointer-events: none;
    }
    .tag {
        position: absolute;
        top: calc(var(--ruler) + var(--row) * var(--index) - 4px);
        left: calc(var(--names) + var(--x));
        z-index: 13;
        padding: 3px 8px;
        border-radius: 5px;
        transform: translate(-50%, -100%);
        background: var(--sel);
        color: #1d1700;
        font-size: 13px;
        font-weight: 700;
        white-space: nowrap;
        pointer-events: none;
    }
}
.pult .layer-menu {
    position: fixed;
    z-index: 50;
    width: 236px;
    padding: 6px;
    border: 1px solid #5c5c5c;
    border-radius: 10px;
    background: #3a3a3a;
    box-shadow: 0 10px 30px #000a;
    button {
        display: flex;
        gap: 11px;
        align-items: center;
        width: 100%;
        min-height: 44px;
        padding: 0 10px;
        border-radius: 7px;
    }
    button:hover,
    button:focus-visible {
        background: #1f66c1;
    }
    svg {
        flex: none;
        width: 22px;
        height: 22px;
        fill: currentColor;
    }
}
</style>
