<script setup lang="ts">
import { useElementVisibility } from '@vueuse/core'
import { computed, onBeforeUnmount, ref, useTemplateRef } from 'vue'

import { baseName, durationText } from '../../media'
import { toClipSource } from '../../stores/media'
import type { ClipSource, MediaFile } from '../../types'
import { startDrag } from '../../useDrag'
import { useFrame } from '../../useFrame'
import NameInput from './NameInput.vue'

const props = defineProps<{
    file: MediaFile
    renaming: boolean
    /** Показать папку: в общем списке без неё не понять, где лежит файл. */
    withFolder: boolean
    canDrag: boolean
    canAdd: boolean
    addHint: string
}>()
const emit = defineEmits<{
    add: [clip: ClipSource]
    renamed: [name: string | null]
    /** Секунда ролика под курсором, `null` — курсор ушёл. */
    skim: [seconds: number | null]
    /** Щелчок по миниатюре: выбрать с этого места. */
    pick: [seconds: number]
}>()

const root = useTemplateRef('root')
const visible = useElementVisibility(root)
// Кадры берём только для видимых строк: в папке могут быть сотни роликов.
const frame = useFrame(() => (visible.value ? props.file.path : ''))
const length = computed(() => (props.file.duration > 0 ? durationText(props.file.duration) : 'Длина неизвестна'))

/** Место под курсором, доля ширины миниатюры. */
const share = ref<number | null>(null)

function skim(event: PointerEvent) {
    // С нажатой кнопкой ролик тащат, а у пальца наведения нет.
    if (event.pointerType !== 'mouse' || event.buttons) return
    const { left, width } = (event.currentTarget as HTMLElement).getBoundingClientRect()

    share.value = Math.min(1, Math.max(0, (event.clientX - left) / width))
    emit('skim', secondsAt(share.value))
}
function stopSkim() {
    if (share.value === null) return
    share.value = null
    emit('skim', null)
}
/** Самый конец не берём: последнего кадра там уже нет. */
function secondsAt(place: number) {
    return place * Math.max(0, props.file.duration - 0.1)
}
function pick(event: MouseEvent) {
    if (share.value === null) return
    event.stopPropagation()
    emit('pick', secondsAt(share.value))
}
onBeforeUnmount(stopSkim)

function onPointerdown(event: PointerEvent) {
    if (!props.canDrag || (event.target as HTMLElement).closest('button, input')) return
    const { file } = props

    startDrag(event, { type: 'clip', clip: toClipSource(file), path: file.path, image: frame.value || undefined })
}
</script>
<template>
    <div ref="root" class="li" role="option" tabindex="0" @pointerdown="onPointerdown">
        <span
            class="th"
            :style="{ backgroundImage: frame ? `url('${frame}')` : undefined }"
            @pointermove="skim"
            @pointerleave="stopSkim"
            @click="pick"
        >
            <i v-if="share !== null" :style="{ left: `${share * 100}%` }" />
        </span>
        <span>
            <NameInput v-if="renaming" :name="file.name" label="Новое имя" @done="emit('renamed', $event)" />
            <template v-else>
                <b :title="file.name">{{ file.name }}</b>
                <small class="num">
                    {{ length
                    }}<template v-if="withFolder && file.folder"
                        >,
                        <span :title="file.folder.split('/').join(' / ')">{{ baseName(file.folder) }}</span></template
                    >
                </small>
            </template>
        </span>
        <button
            type="button"
            :aria-label="`Поставить следующим: ${file.name}`"
            :title="addHint"
            :disabled="!canAdd"
            @click.stop="emit('add', toClipSource(file))"
        >
            +
        </button>
    </div>
</template>
