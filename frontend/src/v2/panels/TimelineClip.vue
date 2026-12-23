<script setup lang="ts">
import { computed } from 'vue'

import { clipCount, hoursMinutes, lengthText } from '../format'
import { fillerTitle } from '../schedule'
import { type Block, clipId, MIN_CLIP_WIDTH } from '../timeline'
import { useFrame } from '../useFrame'

// Уже этих ширин подпись и время на клипе не читаются.
const LABEL_WIDTH = 34
const TIME_WIDTH = 64
const FILLER_TIME_WIDTH = 120
// На более узком ролике ручек нет, иначе его не за что тащить.
const TRIM_WIDTH = 36
const GRIP_WIDTH = 24

const props = defineProps<{
    block: Block
    /** Пикселей в секунде. */
    pixels: number
    dayStart: number
    /** Путь заставки, чтобы показать её кадр. */
    filler: string
    selected?: boolean
    locked?: boolean
    /** Уже прошёл: на месте не меняется, но вперёд можно утащить его копию. */
    reusable?: boolean
    dragged?: boolean
    /** Ролик в эфире: можно вынести вверх, перемотать и сократить. */
    removable?: boolean
    /** Тень на месте вставки: нажать нельзя. */
    passive?: boolean
    /** Доля от 0 до 1, которая уже вышла, — только у клипа в эфире. */
    played?: number
}>()

const kind = computed(() => props.block.segment.kind)
const isFiller = computed(() => kind.value === 'filler')
const isPack = computed(() => props.block.count > 1)
const width = computed(() => Math.max(isFiller.value ? 1 : MIN_CLIP_WIDTH - 2, props.block.duration * props.pixels - 2))
const frame = useFrame(() => {
    if (isPack.value || width.value < MIN_CLIP_WIDTH) return ''
    // Какая общая заставка шла раньше, сервер не сообщает.
    if (isFiller.value && props.block.state === 'past' && !props.block.segment.own) return ''
    return props.block.segment.source || (isFiller.value ? props.filler : '')
})
/** Ширина зоны захвата у края ролика, 0 — обрезать нельзя. */
const grip = computed(() => {
    if (kind.value !== 'clip' || isPack.value || (props.locked && !props.removable) || props.passive) return 0
    // Пока край тянут, ручка остаётся: у пальца нельзя убирать элемент, которого он коснулся.
    return width.value >= TRIM_WIDTH || props.dragged ? Math.min(GRIP_WIDTH, width.value / 4) : 0
})
const time = computed(() => hoursMinutes(props.dayStart + props.block.start))
const name = computed(() => (isPack.value ? clipCount(props.block.count) : props.block.segment.name))
const label = computed(() => {
    const timed = width.value > (isFiller.value ? FILLER_TIME_WIDTH : TIME_WIDTH)

    return timed ? `${time.value} ${name.value}` : name.value
})
const button = computed(() => {
    const past = isFiller.value && props.block.state === 'past'

    if (past || props.passive) return { 'aria-hidden': props.passive || undefined }
    if (isFiller.value) {
        const title = fillerTitle(props.block.segment)

        return {
            role: 'button',
            tabindex: 0,
            'data-gap': props.block.start,
            'aria-pressed': !!props.selected,
            'aria-label': `${title}, ${time.value}, ${lengthText(props.block.duration)}`,
            title: `${time.value} ${title}`,
        }
    }
    return {
        role: 'button',
        tabindex: 0,
        'data-id': isPack.value ? undefined : clipId(props.block.segment),
        'data-pack': isPack.value ? props.block.key : undefined,
        'data-count': isPack.value ? props.block.count : undefined,
        'aria-pressed': isPack.value ? undefined : !!props.selected,
        'aria-label': `${name.value}, ${time.value}, ${lengthText(props.block.duration)}`,
        title: isPack.value ? 'Показать крупнее' : `${time.value} ${name.value}`,
    }
})
</script>
<template>
    <div
        class="clip"
        :class="{
            'gap fill': isFiller,
            live: kind === 'live' && !isPack,
            pack: isPack,
            old: block.state === 'past',
            on: played !== undefined,
            lock: locked,
            again: reusable && !isPack,
            held: removable,
            sel: selected || passive,
            drag: dragged || passive,
        }"
        :style="{
            left: `${block.start * pixels + 1}px`,
            width: `${width}px`,
            backgroundImage: frame ? `url('${frame}')` : undefined,
        }"
        v-bind="button"
    >
        <div v-if="played !== undefined" class="pl" :style="{ width: `${played * 100}%` }" />
        <div v-if="width > LABEL_WIDTH" class="nm num">{{ label }}</div>
        <div v-if="kind === 'live' && !isPack && !locked && !passive" class="grip" data-grip="resize" />
        <template v-if="grip">
            <div v-if="!locked" class="grip trim" data-grip="trimStart" :style="{ width: `${grip}px` }" />
            <div class="grip trim end" data-grip="trimEnd" :style="{ width: `${grip}px` }" />
        </template>
    </div>
</template>
<style>
.pult {
    .clip:not(.gap) {
        z-index: 1;
    }
    .clip.lock {
        touch-action: auto;
    }
    .clip.lock.held {
        cursor: grab;
    }
    .clip.lock.again {
        cursor: copy;
    }
    .clip.gap[data-gap] {
        cursor: pointer;
        pointer-events: auto;
        touch-action: auto;
    }
    .clip.pack {
        cursor: zoom-in;
        touch-action: auto;
        background-image: repeating-linear-gradient(90deg, #24446f 0 7px, #18304f 7px 9px);
    }
    .clip.drag {
        z-index: 5;
    }
    /* Поднятый ролик рисует TimelinePanel поверх панелей, на дорожке остаётся пустое место. */
    .clip.drag.lifted {
        opacity: 0;
    }
    .grip.trim {
        right: auto;
        left: 0;
        background: none;
    }
    .grip.trim.end {
        right: 0;
        left: auto;
    }
    .grip.trim::before {
        content: '';
        position: absolute;
        top: 0;
        bottom: 0;
        left: 0;
        width: min(8px, 60%);
        border-radius: 5px 0 0 5px;
        background: var(--sel);
        opacity: 0;
    }
    .grip.trim.end::before {
        right: 0;
        left: auto;
        border-radius: 0 5px 5px 0;
    }
    .clip:hover .grip.trim::before {
        opacity: 0.55;
    }
    .clip.sel .grip.trim::before,
    .grip.trim:hover::before {
        opacity: 1;
    }
}
</style>
