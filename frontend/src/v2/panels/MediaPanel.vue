<script setup lang="ts">
import { useEventListener, useIntervalFn } from '@vueuse/core'
import { computed, nextTick, ref, shallowRef, useTemplateRef, watch } from 'vue'

import { baseName, countFiles, folderLoss, isClip, parentPath, PICTURE_EXTENSIONS } from '../media'
import PultIcon from '../PultIcon.vue'
import RemoveButton from '../RemoveButton.vue'
import { isInside } from '../schedule'
import { useBroadcast } from '../stores/broadcast'
import { type LayerUse, useLayers } from '../stores/layers'
import { labelOf, type MediaSelection, useMedia } from '../stores/media'
import { useSchedule } from '../stores/schedule'
import { usePultUi } from '../stores/ui'
import { TEXTS } from '../texts'
import type { ClipSource, MediaFile } from '../types'
import { drag, refreshDrag, startDrag, useDropTarget } from '../useDrag'
import MediaList from './media/MediaList.vue'
import MediaPreview from './media/MediaPreview.vue'
import MiniPlayer from './media/MiniPlayer.vue'

const LIVE_SECONDS = 3600
/** У края списка перетаскивание прокручивает его. */
const SCROLL_EDGE = 22
const SCROLL_STEP = 6

const broadcast = useBroadcast()
const schedule = useSchedule()
const layers = useLayers()
const media = useMedia()
const ui = usePultUi()

const list = useTemplateRef('list')
const picker = useTemplateRef('picker')
const newFolder = useTemplateRef('newFolder')
const player = useTemplateRef('player')

const selection = ref<MediaSelection | null>(null)
const view = ref<'folders' | 'all'>('folders')
/** Папка под указателем, корень — пустая строка. */
const overFolder = ref<string | null>(null)
/** Откуда открыть выбранный ролик. */
const start = shallowRef({ seconds: 0 })
/** Место маленького плеера в секундах. */
const playhead = ref(0)
/** Окно просмотра открыто: с какого места и играл ли ролик. */
const enlarged = shallowRef<{ seconds: number; playing: boolean } | null>(null)
/** Над окном держат файлы с компьютера. */
const filesOver = ref(false)

const live: ClipSource = { source: '', name: TEXTS.live, duration: LIVE_SECONDS, kind: 'live' }

/** Выбранный ролик. Картинку плеер не открывает. */
const selectedFile = computed(() => {
    const path = selection.value?.type === 'file' ? selection.value.path : null

    return media.allFiles.find((file) => file.path === path)
})
const clips = computed(() => (list.value?.files ?? []).filter(isClip))
/** С плеером большой кнопке загрузки места нет. Пока над окном держат файлы, она нужна как цель. */
const compact = computed(() => selectedFile.value !== undefined && !filesOver.value)
const addHint = (duration: number) => schedule.addHint ?? schedule.addPlace(duration)
const canUpload = computed(() => can('upload'))
const canMove = computed(() => can('move'))
/** Папка, куда попадут загрузка и новая папка. */
const targetFolder = computed(() => {
    if (!selection.value) return ''
    return selection.value.type === 'folder' ? selection.value.path : parentPath(selection.value.path)
})
const target = computed(() => baseName(targetFolder.value))
const accept = computed(() => {
    const videos = media.extensions.map((item) => `.${item}`)

    return [...(videos.length ? videos : ['video/*', '.mkv']), ...PICTURE_EXTENSIONS].join()
})
const uploadHint = computed(() => {
    if (media.rights?.upload === false) return TEXTS.noRights
    return target.value ? `Перетащите видео или картинки в папку «${target.value}»` : 'Перетащите видео или картинки'
})

function can(action: 'upload' | 'delete' | 'move' | 'create_directory') {
    return broadcast.online && media.rights?.[action] !== false
}

// Просмотр

function openAt(seconds: number) {
    start.value = { seconds }
    playhead.value = seconds
}
function selectFile(path: string) {
    openAt(0)
    selection.value = { type: 'file', path }
}
async function togglePlay({ path }: MediaFile) {
    if (selectedFile.value?.path !== path) selectFile(path)
    await nextTick()
    player.value?.toggle()
}
function closeEnlarged(seconds: number) {
    enlarged.value = null
    start.value = { seconds }
    void list.value?.focusRow(selectedFile.value?.path)
}
watch(selectedFile, (file, before) => {
    // Плеер занял часть списка, строка могла уйти за край.
    if (file && !before) void list.value?.scrollToRow(file.path)
})

// Папка и удаление

async function createFolder() {
    const path = await media.createFolder(targetFolder.value)
    if (path === false) return
    selection.value = { type: 'folder', path }
    await list.value?.show(path)
    list.value?.openFolder(path)
    list.value?.startRename()
}

async function moveTo(item: MediaSelection, folder: string) {
    const path = await media.moveTo(item, folder)
    if (path === false) return
    selection.value = { type: item.type, path }
    list.value?.openFolder(folder)
}

/**
 * Почему файл или папку нельзя удалить, по свежим настройкам и расписанию. Пустая строка — можно. `uses` — где на слоях
 * стоит картинка.
 */
async function checkRemoval(item: MediaSelection): Promise<{ block: string; uses: LayerUse[] }> {
    try {
        await media.refreshUsage()
        const block = media.blockNow(item)
        if (block) return { block, uses: [] }

        await media.refreshSchedule()
        if (item.type === 'folder') {
            await media.walk(item.path)
            if (countFiles(media.folders, item.path) === null) throw new Error('папка не открылась')
        }
        const uses = await layers.usesOf(item.path)

        return { block: (await media.removalBlock(item)) || media.layerBlock(item, uses), uses }
    } catch (error) {
        return { block: `Удалить сейчас нельзя: ${error instanceof Error ? error.message : ''}`, uses: [] }
    }
}

async function askRemoval() {
    const item = selection.value
    if (!item || !can('delete') || media.busy !== null) return
    /** Причина отказа, `null` — ещё проверяем. */
    const block = ref<string | null>(null)
    const uses = ref<LayerUse[]>([])
    const loss = () => {
        const above = media.layerLoss(item, uses.value)

        if (item.type === 'folder') return [folderLoss(media.folders, item.path), above].filter(Boolean).join(' ')
        return above || 'Вернуть файл будет нельзя.'
    }
    const answer = ui.choose({
        title: () => block.value || `Удалить «${labelOf(item)}»?`,
        text: () => (block.value === null ? 'Проверяем расписание…' : block.value ? '' : loss()),
        options: () => (block.value ? [] : [TEXTS.remove]),
        cancel: () => (block.value ? 'ОК' : TEXTS.cancel),
        waiting: () => block.value === null,
        danger: true,
    })

    void checkRemoval(item).then((result) => {
        uses.value = result.uses
        block.value = result.block
    })
    if ((await answer) === null) return list.value?.focusRow(item.path)
    if (await media.remove(item)) newFolder.value?.focus()
}

// Перетаскивание внутри пульта

/** На папку — в неё, на ролик — в его папку, на свободное место — в корень. */
function folderAt(element: Element | null) {
    return element?.closest<HTMLElement>('[data-folder]')?.dataset.folder ?? ''
}

useDropTarget('folder', {
    over(item, { clientX, clientY }) {
        if (item.type === 'live' || list.value?.flat || !canMove.value) return false
        const folder = folderAt(document.elementFromPoint(clientX, clientY))
        const allowed = folder !== parentPath(item.path) && !isInside(folder, item.path)

        overFolder.value = allowed ? folder : null
        return allowed
    },
    leave: () => (overFolder.value = null),
    drop(item, { clientX, clientY }) {
        if (item.type === 'live') return
        const type = item.type === 'folder' ? 'folder' : 'file'

        void moveTo({ type, path: item.path }, folderAt(document.elementFromPoint(clientX, clientY)))
    },
})

const scrolling = useIntervalFn(
    () => {
        const box = list.value?.box
        if (!box) return
        const { left, right, top, bottom } = box.getBoundingClientRect()
        if (drag.x < left || drag.x > right) return
        const up = drag.y > top - SCROLL_EDGE && drag.y < top + SCROLL_EDGE
        const down = drag.y > bottom - SCROLL_EDGE && drag.y < bottom + SCROLL_EDGE
        if (!up && !down) return
        const before = box.scrollTop

        box.scrollTop += up ? -SCROLL_STEP : SCROLL_STEP
        if (box.scrollTop !== before) refreshDrag()
    },
    16,
    { immediate: false },
)
watch(
    () => drag.item !== null,
    (active) => (active ? scrolling.resume() : scrolling.pause()),
)

function dragLive(event: PointerEvent) {
    if (broadcast.online && !(event.target as HTMLElement).closest('button')) {
        startDrag(event, { type: 'live', clip: live })
    }
}

// Файлы с компьютера

function pickFiles(event: Event) {
    const input = event.target as HTMLInputElement

    // Копия списка: сброс поля, чтобы тот же файл можно было выбрать ещё раз, его опустошает.
    void media.upload([...(input.files ?? [])], targetFolder.value)
    input.value = ''
}

function carriesFiles({ dataTransfer }: DragEvent) {
    return dataTransfer?.types.includes('Files') === true
}
function filesTarget(event: DragEvent) {
    const element = event.target instanceof Element ? event.target : null

    return !list.value?.flat && element && list.value?.box?.contains(element) ? folderAt(element) : undefined
}
function stopFiles() {
    filesOver.value = false
    overFolder.value = null
}

useEventListener(window, 'dragover', (event: DragEvent) => {
    if (!carriesFiles(event)) return
    event.dataTransfer!.dropEffect = canUpload.value ? 'copy' : 'none'
    filesOver.value = canUpload.value
    if (!canUpload.value) return
    ui.mediaOpen = true
    overFolder.value = filesTarget(event) ?? null
})
useEventListener(window, 'dragleave', (event: DragEvent) => {
    // Без relatedTarget указатель ушёл из окна, а не на соседний элемент.
    if (!event.relatedTarget) stopFiles()
})
useEventListener(window, 'drop', (event: DragEvent) => {
    if (!carriesFiles(event)) return
    stopFiles()
    if (canUpload.value) void media.upload([...event.dataTransfer!.files], filesTarget(event) ?? targetFolder.value)
})
useEventListener(window, 'beforeunload', (event: BeforeUnloadEvent) => {
    if (media.uploads.length) event.preventDefault()
})

watch(
    () => broadcast.online,
    (online) => {
        if (online && Object.keys(media.errors).length) void media.loadAll()
    },
)
watch(
    () => media.channel,
    () => (view.value = 'folders'),
)
</script>
<template>
    <aside class="lib" :class="{ files: filesOver, compact }" :aria-label="TEXTS.media">
        <MediaList
            ref="list"
            v-model:selection="selection"
            v-model:view="view"
            uploads
            :over="overFolder"
            :add="{ allowed: schedule.addHint === undefined, hint: addHint }"
            :can-rename="canMove"
            :drag-files="broadcast.online"
            :drag-folders="canMove"
            :playhead="playhead"
            @pick="(_, seconds) => openAt(seconds)"
            @play="togglePlay"
            @add="schedule.add($event)"
            @remove="askRemoval"
        >
            <template #between>
                <MiniPlayer
                    v-if="selectedFile"
                    ref="player"
                    :file="selectedFile"
                    :start="start"
                    @enlarge="(seconds, playing) => (enlarged = { seconds, playing })"
                    @moved="playhead = $event"
                />
            </template>
            <template #first>
                <div class="li" role="option" aria-selected="false" tabindex="0" @pointerdown="dragLive">
                    <span class="th live" />
                    <span>
                        <b>{{ TEXTS.live }}</b>
                        <small>Камера или OBS</small>
                    </span>
                    <button
                        type="button"
                        :aria-label="`Поставить: ${TEXTS.live}. ${addHint(live.duration)}`"
                        :title="addHint(live.duration)"
                        :disabled="schedule.addHint !== undefined"
                        @click="schedule.add(live)"
                    >
                        +
                    </button>
                </div>
            </template>
        </MediaList>

        <button v-if="!compact" type="button" class="upl" :disabled="!canUpload" @click="picker?.click()">
            <PultIcon name="plus" />
            <b>Загрузить</b>
            <small>{{ uploadHint }}</small>
        </button>
        <input ref="picker" type="file" :accept="accept" multiple hidden @change="pickFiles" />
        <div class="fb">
            <button
                v-if="compact"
                type="button"
                class="sq"
                aria-label="Загрузить"
                :title="`Загрузить. ${uploadHint}`"
                :disabled="!canUpload"
                @click="picker?.click()"
            >
                <PultIcon name="plus" />
            </button>
            <button
                v-if="view === 'folders'"
                ref="newFolder"
                type="button"
                :title="target ? `Новая папка в «${target}»` : 'Новая папка'"
                :disabled="!can('create_directory') || media.busy !== null"
                @click="createFolder"
            >
                <PultIcon name="folderPlus" />Папка
            </button>
            <span class="sp" />
            <button
                type="button"
                class="sq"
                aria-label="Переименовать"
                title="Переименовать"
                :disabled="!selection || !canMove || media.busy !== null"
                @click="list?.startRename()"
            >
                <PultIcon name="pencil" />
            </button>
            <RemoveButton
                class="sq"
                :disabled="!selection || !can('delete') || media.busy !== null"
                @click="askRemoval"
            />
        </div>

        <MediaPreview
            v-if="enlarged && selectedFile"
            :file="selectedFile"
            :start="enlarged"
            :files="clips"
            :can-add="schedule.addHint === undefined"
            :add-hint="addHint(selectedFile.duration)"
            @show="selectFile($event.path)"
            @add="schedule.add($event)"
            @close="closeEnlarged"
        />
    </aside>
</template>
<style>
/* Второй класс нужен, чтобы правила были сильнее общих из v2.css при любом порядке файлов. */
.pult .lib {
    position: relative;
    /* Три строки списка видны всегда, остальное забирает плеер. */
    &.compact .mlist {
        flex: 1 0 132px;
    }
    @media (pointer: coarse), (max-width: 600px) {
        .fb button {
            min-height: 40px;
        }
        .fb .sq {
            width: 40px;
        }
    }
}
</style>
