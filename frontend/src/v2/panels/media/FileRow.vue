<script setup lang="ts">
import { useElementVisibility } from '@vueuse/core'
import { computed, ref, useTemplateRef } from 'vue'

import { baseName, durationText, isPicture, pictureFormat } from '../../media'
import { toClipSource } from '../../stores/media'
import type { ClipSource, MediaFile } from '../../types'
import { nearestFrame } from '../../strip'
import PultIcon from '../../PultIcon.vue'
import { startDrag } from '../../useDrag'
import { useFrame } from '../../useFrame'
import { useStrip } from '../../useStrip'
import NameInput from './NameInput.vue'
import StripFrame from './StripFrame.vue'

const props = defineProps<{
    file: MediaFile
    renaming: boolean
    /** Показать папку: в общем списке без неё не понять, где лежит файл. */
    withFolder: boolean
    canDrag: boolean
    /** Кнопка «+». Без неё ролик на таймлайн отсюда не ставят. */
    add?: { allowed: boolean; hint: string }
    /** Кнопка «⋯» с действиями над файлом. */
    menu?: boolean
    /** Место плеера, если в нём открыт этот ролик. */
    playhead: number | null
}>()
const emit = defineEmits<{
    add: [clip: ClipSource]
    menu: [button: HTMLElement]
    renamed: [name: string | null]
    /** Щелчок по миниатюре: выбрать с этого места. */
    pick: [seconds: number]
}>()

const root = useTemplateRef('root')
const picture = computed(() => isPicture(props.file))
const hasAdd = computed(() => props.add !== undefined && !picture.value)
const visible = useElementVisibility(root)
// Кадры берём только для видимых строк: в папке могут быть сотни роликов.
const frame = useFrame(() => (visible.value ? props.file.path : ''))
const near = ref(false)
const strip = useStrip(
    () => (visible.value && !picture.value ? props.file.path : ''),
    () => near.value || props.playhead !== null,
)

/** Место под курсором, доля ширины миниатюры. */
const share = ref<number | null>(null)
/** Секунда под курсором. С лентой это точное время показанного кадра. */
const hovered = computed(() => {
    if (share.value === null) return null
    const seconds = secondsAt(share.value)

    return strip.value ? strip.value.times[nearestFrame(strip.value.times, seconds)]! : seconds
})
const shown = computed(() => hovered.value ?? props.playhead)
/** Линия под курсором идёт за ним, без курсора стоит на месте плеера. */
const line = computed(() => {
    const { duration } = props.file

    if (share.value !== null) return share.value
    return props.playhead !== null && duration > 0 ? Math.min(1, props.playhead / duration) : null
})
const details = computed(() => {
    if (picture.value) return pictureFormat(props.file)
    if (!(props.file.duration > 0)) return 'Длина неизвестна'
    const total = durationText(props.file.duration)

    return hovered.value === null ? total : `${durationText(hovered.value)} / ${total}`
})

function skim(event: PointerEvent) {
    // С нажатой кнопкой ролик тащат, а у пальца наведения нет.
    if (picture.value || event.pointerType !== 'mouse' || event.buttons) return
    const { left, width } = (event.currentTarget as HTMLElement).getBoundingClientRect()

    share.value = Math.min(1, Math.max(0, (event.clientX - left) / width))
}
/** Самый конец не берём: последнего кадра там уже нет. */
function secondsAt(place: number) {
    return place * Math.max(0, props.file.duration - 0.1)
}
function pick(event: MouseEvent) {
    if (hovered.value === null) return
    event.stopPropagation()
    emit('pick', hovered.value)
}

function onPointerdown(event: PointerEvent) {
    if (!props.canDrag || (event.target as HTMLElement).closest('button, input')) return
    const { file } = props

    startDrag(event, { type: 'clip', clip: toClipSource(file), path: file.path, image: frame.value || undefined })
}
</script>
<template>
    <div
        ref="root"
        class="li"
        :class="{ wide: !hasAdd && !menu, img: picture }"
        role="option"
        tabindex="0"
        @pointerenter="near = $event.pointerType === 'mouse'"
        @pointerleave="near = false"
        @pointerdown="onPointerdown"
    >
        <span
            class="th"
            :style="{ backgroundImage: frame ? `url('${frame}')` : undefined }"
            @pointermove="skim"
            @pointerleave="share = null"
            @click="pick"
        >
            <StripFrame v-if="strip && shown !== null" :strip="strip" :seconds="shown" />
            <i v-if="line !== null" :style="{ left: `${line * 100}%` }" />
        </span>
        <span>
            <NameInput v-if="renaming" :name="file.name" label="Новое имя" @done="emit('renamed', $event)" />
            <template v-else>
                <b :title="file.name">{{ file.name }}</b>
                <small class="num">
                    {{ details
                    }}<template v-if="withFolder && file.folder"
                        >,
                        <span :title="file.folder.split('/').join(' / ')">{{ baseName(file.folder) }}</span></template
                    >
                </small>
            </template>
        </span>
        <span v-if="menu || hasAdd" class="acts">
            <button
                v-if="menu"
                type="button"
                class="more"
                aria-haspopup="menu"
                :aria-label="`Действия: ${file.name}`"
                title="Действия"
                @click.stop="emit('menu', $event.currentTarget as HTMLElement)"
            >
                <PultIcon name="dots" />
            </button>
            <button
                v-if="add && hasAdd"
                type="button"
                :aria-label="`Поставить: ${file.name}. ${add.hint}`"
                :title="add.hint"
                :disabled="!add.allowed"
                @click.stop="emit('add', toClipSource(file))"
            >
                +
            </button>
        </span>
    </div>
</template>
