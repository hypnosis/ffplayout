<script setup lang="ts">
import { useEventListener, useIntervalFn } from '@vueuse/core'
import { computed, nextTick, ref, shallowRef, useTemplateRef, watch } from 'vue'

import { clipCount } from '../format'
import {
    baseName,
    countFiles,
    extensionOf,
    flatRows,
    type MediaRow,
    parentPath,
    subtree,
    treeRows,
    withoutExtension,
} from '../media'
import PultIcon from '../PultIcon.vue'
import { isInside } from '../schedule'
import { useBroadcast } from '../stores/broadcast'
import { type MediaSelection, useMedia } from '../stores/media'
import { useSchedule } from '../stores/schedule'
import { usePultUi } from '../stores/ui'
import { TEXTS } from '../texts'
import type { ClipSource, MediaFile, MediaFolder } from '../types'
import { drag, refreshDrag, startDrag, useDropTarget } from '../useDrag'
import FileRow from './media/FileRow.vue'
import HoverFrame from './media/HoverFrame.vue'
import MediaPreview from './media/MediaPreview.vue'
import MiniPlayer from './media/MiniPlayer.vue'
import NameInput from './media/NameInput.vue'

const LIVE_SECONDS = 3600
/** У края списка перетаскивание прокручивает его. */
const SCROLL_EDGE = 22
const SCROLL_STEP = 6

interface Removal {
    item: MediaSelection
    text: string
    state: 'checking' | 'allowed' | 'blocked'
}

const broadcast = useBroadcast()
const schedule = useSchedule()
const media = useMedia()
const ui = usePultUi()

const list = useTemplateRef('list')
const picker = useTemplateRef('picker')
const newFolder = useTemplateRef('newFolder')
const refuse = useTemplateRef('refuse')
const player = useTemplateRef('player')

const renaming = ref<string | null>(null)
const removal = ref<Removal | null>(null)
/** Папка под указателем, корень — пустая строка. */
const overFolder = ref<string | null>(null)
/** Откуда открыть выбранный ролик. */
const start = shallowRef({ seconds: 0 })
/** Кадр под курсором. */
const skimmed = shallowRef<{ file: MediaFile; seconds: number } | null>(null)
/** Окно просмотра открыто: с какого места и играл ли ролик. */
const enlarged = shallowRef<{ seconds: number; playing: boolean } | null>(null)
/** Над окном держат файлы с компьютера. */
const filesOver = ref(false)

const live: ClipSource = { source: '', name: TEXTS.live, duration: LIVE_SECONDS, kind: 'live' }

const flat = computed(() => media.view === 'all')
const rows = computed(() => (flat.value ? flatRows(media, media.allFiles) : treeRows(media)))
const files = computed(() => rows.value.flatMap((row) => (row.type === 'file' ? [row.file] : [])))
const selectedFile = computed(() => {
    const { selection } = media

    return selection?.type === 'file' ? media.allFiles.find(({ path }) => path === selection.path) : undefined
})
/** С плеером большой кнопке загрузки места нет. Пока над окном держат файлы, она нужна как цель. */
const compact = computed(() => selectedFile.value !== undefined && !filesOver.value)
const addHint = computed(() => schedule.editHint || 'На ближайшее свободное место')
const canUpload = computed(() => can('upload'))
const canMove = computed(() => can('move'))
const target = computed(() => baseName(media.targetFolder))
const accept = computed(() => media.extensions.map((item) => `.${item}`).join() || 'video/*,.mkv')
const uploadHint = computed(() => {
    if (media.rights?.upload === false) return TEXTS.noRights
    return target.value ? `Перетащите видео в папку «${target.value}»` : 'Перетащите видео сюда'
})

function can(action: 'upload' | 'delete' | 'move' | 'create_directory') {
    return broadcast.online && media.rights?.[action] !== false
}

function isSelected(type: MediaSelection['type'], path: string) {
    return media.selection?.type === type && media.selection.path === path
}

function clickFolder({ path }: MediaFolder) {
    // Первое нажатие выбирает и раскрывает, закрывает только нажатие по уже выбранной.
    if (isSelected('folder', path) || !media.opened.includes(path)) media.toggle(path)
    media.selection = { type: 'folder', path }
}

function clickFile(path: string) {
    if (isSelected('file', path)) media.selection = null
    else selectFile(path)
}

function selectFile(path: string, seconds = 0) {
    start.value = { seconds }
    media.selection = { type: 'file', path }
}

async function setView(view: 'folders' | 'all') {
    if (media.view === view) return
    removal.value = renaming.value = null
    media.setView(view)
    await nextTick()
    const selected = list.value?.querySelector('[aria-selected="true"]')

    if (selected) selected.scrollIntoView({ block: 'nearest' })
    else list.value?.scrollTo({ top: 0 })
}

// Просмотр

function skim(file: MediaFile, seconds: number | null) {
    if (seconds !== null) skimmed.value = { file, seconds }
    else if (skimmed.value?.file.path === file.path) skimmed.value = null
}
async function togglePlay({ path }: MediaFile) {
    if (!isSelected('file', path)) selectFile(path)
    await nextTick()
    player.value?.toggle()
}
function closeEnlarged(seconds: number) {
    enlarged.value = null
    start.value = { seconds }
    void focusRow(selectedFile.value?.path)
}
watch(selectedFile, async (file, before) => {
    if (!file || before) return
    // Плеер занял часть списка, строка могла уйти за край.
    await nextTick()
    rowOf(file.path)?.scrollIntoView({ block: 'nearest' })
})

// Папка, имя, удаление

function rowOf(path: string | undefined) {
    return [...(list.value?.querySelectorAll<HTMLElement>('[data-path]') ?? [])].find(
        (item) => item.dataset.path === path,
    )
}

async function focusRow(path: string | undefined) {
    await nextTick()
    rowOf(path)?.focus()
}

async function createFolder() {
    if (!(await media.createFolder(media.targetFolder))) return
    if (canMove.value) renaming.value = media.selection?.path ?? null
}

function startRename() {
    if (media.selection && canMove.value && media.busy === null) renaming.value = media.selection.path
}

async function finishRename(item: MediaSelection, name: string | null) {
    renaming.value = null
    if (name !== null) await media.rename(item, item.type === 'file' ? name + extensionOf(item.path) : name)
    // Пока имя сохранялось, могли начать другое дело.
    if (document.activeElement === document.body) await focusRow(media.selection?.path)
}

function removalText({ type, path }: MediaSelection) {
    if (type === 'file') return `Удалить «${media.allFiles.find((file) => file.path === path)?.name}»?`
    const nested = subtree(media.folders, path).length - 1
    const files = countFiles(media.folders, path) ?? 0
    const inside = [nested && `вложенных папок ${nested}`, files && clipCount(files)].filter(Boolean).join(', ')

    return `Удалить папку «${baseName(path)}» и всё её содержимое, включая файлы, которых нет в списке?${inside && ` В списке: ${inside}.`}`
}

async function askRemoval() {
    const item = media.selection
    if (!item || !can('delete') || media.busy !== null) return
    const question: Removal = { item, text: 'Проверяем расписание…', state: 'checking' }

    removal.value = question
    void nextTick(() => refuse.value?.focus())
    let next: Removal
    try {
        await media.refreshUsage()
        let block = media.blockNow(item)

        if (!block) {
            await media.refreshSchedule()
            if (item.type === 'folder') await media.walk(item.path)
            if (item.type === 'folder' && countFiles(media.folders, item.path) === null) {
                throw new Error('папка не открылась')
            }
            block = await media.removalBlock(item)
        }
        next = block
            ? { item, text: block, state: 'blocked' }
            : { item, text: `${removalText(item)} Восстановить будет нельзя.`, state: 'allowed' }
    } catch (error) {
        const reason = error instanceof Error ? error.message : ''
        next = { item, text: `Удалить сейчас нельзя: ${reason}`, state: 'blocked' }
    }
    if (removal.value?.item === item) removal.value = next
}

function closeRemoval() {
    const path = removal.value?.item.path

    removal.value = null
    void focusRow(path)
}

async function confirmRemoval() {
    const item = removal.value?.item

    removal.value = null
    if (!item) return
    await media.remove(item)
    newFolder.value?.focus()
}

function onKeydown(event: KeyboardEvent) {
    const row = event.target as HTMLElement
    if (!row.matches('.li') || drag.item) return
    const { path, type } = row.dataset
    const file = files.value.find((item) => item.path === path)

    if (event.key === ' ' && file) {
        if (!event.repeat) void togglePlay(file)
    } else if (event.key === 'Enter' || event.key === ' ') row.click()
    else if (event.key === 'Escape') media.selection = null
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        const all = [...(list.value?.querySelectorAll<HTMLElement>('.li[tabindex]') ?? [])]
        all[all.indexOf(row) + (event.key === 'ArrowDown' ? 1 : -1)]?.focus()
    } else if (path !== undefined && ['F2', 'Delete', 'Backspace'].includes(event.key)) {
        media.selection = { type: type as MediaSelection['type'], path }
        if (event.key === 'F2') startRename()
        else void askRemoval()
        // Delete и Backspace на таймлайне убирают ролик, сюда это относиться не должно.
        event.stopPropagation()
    } else return
    event.preventDefault()
}

// Перетаскивание внутри пульта

/** На папку — в неё, на ролик — в его папку, на свободное место — в корень. */
function folderAt(element: Element | null) {
    return element?.closest<HTMLElement>('[data-folder]')?.dataset.folder ?? ''
}

useDropTarget('folder', {
    over(item, { clientX, clientY }) {
        if (item.type === 'live' || flat.value || !canMove.value) return false
        const folder = folderAt(document.elementFromPoint(clientX, clientY))
        const allowed = folder !== parentPath(item.path) && !isInside(folder, item.path)

        overFolder.value = allowed ? folder : null
        return allowed
    },
    leave: () => (overFolder.value = null),
    drop(item, { clientX, clientY }) {
        if (item.type === 'live') return
        const type = item.type === 'folder' ? 'folder' : 'file'

        void media.moveTo({ type, path: item.path }, folderAt(document.elementFromPoint(clientX, clientY)))
    },
})

const scrolling = useIntervalFn(
    () => {
        const box = list.value?.getBoundingClientRect()
        if (!box || drag.x < box.left || drag.x > box.right) return
        const up = drag.y > box.top - SCROLL_EDGE && drag.y < box.top + SCROLL_EDGE
        const down = drag.y > box.bottom - SCROLL_EDGE && drag.y < box.bottom + SCROLL_EDGE
        if (!up && !down) return
        const before = list.value!.scrollTop

        list.value!.scrollTop += up ? -SCROLL_STEP : SCROLL_STEP
        if (list.value!.scrollTop !== before) refreshDrag()
    },
    16,
    { immediate: false },
)
watch(
    () => drag.item !== null,
    (active) => (active ? scrolling.resume() : scrolling.pause()),
)

function dragFolder(event: PointerEvent, { path, name }: MediaFolder) {
    if (canMove.value && !(event.target as HTMLElement).closest('input')) {
        startDrag(event, { type: 'folder', path, name })
    }
}
function dragLive(event: PointerEvent) {
    if (broadcast.online && !(event.target as HTMLElement).closest('button')) {
        startDrag(event, { type: 'live', clip: live })
    }
}

// Файлы с компьютера

function pickFiles(event: Event) {
    const input = event.target as HTMLInputElement

    // Копия списка: сброс поля, чтобы тот же файл можно было выбрать ещё раз, его опустошает.
    void media.upload([...(input.files ?? [])])
    input.value = ''
}

function carriesFiles({ dataTransfer }: DragEvent) {
    return dataTransfer?.types.includes('Files') === true
}
function filesTarget(event: DragEvent) {
    const element = event.target instanceof Element ? event.target : null

    return !flat.value && element && list.value?.contains(element) ? folderAt(element) : undefined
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
    if (canUpload.value) void media.upload([...event.dataTransfer!.files], filesTarget(event))
})
useEventListener(window, 'beforeunload', (event: BeforeUnloadEvent) => {
    if (media.uploads.length) event.preventDefault()
})

watch(
    () => media.uploads.length,
    async (count, before) => {
        if (count <= before) return
        await nextTick()
        list.value?.querySelector('.ld:last-of-type, .ld')?.scrollIntoView({ block: 'nearest' })
    },
)
watch(
    () => broadcast.online,
    (online) => {
        if (online && Object.keys(media.errors).length) void media.loadAll()
    },
)
watch(
    () => media.channel,
    () => (removal.value = renaming.value = null),
)

function retry({ folder }: { folder: string }) {
    void (flat.value ? media.loadAll() : media.load(folder))
}
function emptyText(row: MediaRow & { type: 'note' }) {
    return row.folder ? 'Перетащите ролик сюда' : 'Роликов пока нет'
}
function errorOf(folder: string) {
    return media.errors[folder] ?? Object.values(media.errors)[0]
}
</script>
<template>
    <aside class="lib" :class="{ files: filesOver, compact }" :aria-label="TEXTS.media">
        <div class="vw" role="group" aria-label="Вид списка">
            <button type="button" :aria-pressed="!flat" @click="setView('folders')">
                <PultIcon name="folders" />Папки
            </button>
            <button type="button" :aria-pressed="flat" @click="setView('all')">
                <PultIcon name="list" />Все файлы
            </button>
        </div>

        <MiniPlayer
            v-if="selectedFile && !removal"
            ref="player"
            :file="selectedFile"
            :start="start"
            @enlarge="(seconds, playing) => (enlarged = { seconds, playing })"
        >
            <HoverFrame v-if="skimmed" v-bind="skimmed" />
        </MiniPlayer>
        <HoverFrame v-else-if="skimmed" v-bind="skimmed" />

        <div
            ref="list"
            class="mlist"
            :class="{ over: overFolder === '' }"
            role="listbox"
            :aria-label="flat ? 'Все файлы' : 'Папки и ролики'"
            data-drop="folder"
            @click.self="media.selection = null"
            @keydown="onKeydown"
        >
            <div class="li" role="option" aria-selected="false" tabindex="0" @pointerdown="dragLive">
                <span class="th live" />
                <span>
                    <b>{{ TEXTS.live }}</b>
                    <small>Камера или OBS</small>
                </span>
                <button
                    type="button"
                    :aria-label="`Поставить следующим: ${TEXTS.live}`"
                    :title="addHint"
                    :disabled="!schedule.canEdit"
                    @click="schedule.add(live)"
                >
                    +
                </button>
            </div>

            <template v-for="row in rows" :key="row.key">
                <div
                    v-if="row.type === 'folder'"
                    class="li dir"
                    :class="{
                        op: row.opened,
                        over: overFolder === row.folder.path,
                        gone: media.busy === row.folder.path,
                    }"
                    :style="{ '--lv': row.level }"
                    role="option"
                    tabindex="0"
                    data-type="folder"
                    :data-path="row.folder.path"
                    :data-folder="row.folder.path"
                    :aria-selected="isSelected('folder', row.folder.path)"
                    :aria-expanded="row.opened"
                    @click="clickFolder(row.folder)"
                    @pointerdown="dragFolder($event, row.folder)"
                >
                    <PultIcon name="folder" />
                    <NameInput
                        v-if="renaming === row.folder.path"
                        :name="row.folder.name"
                        label="Имя папки"
                        @done="finishRename({ type: 'folder', path: row.folder.path }, $event)"
                    />
                    <b v-else :title="row.folder.name">{{ row.folder.name }}</b>
                    <small class="num">{{ row.count }}</small>
                    <PultIcon name="caretRight" />
                </div>

                <FileRow
                    v-else-if="row.type === 'file'"
                    :class="{ gone: media.busy === row.file.path }"
                    :style="{ '--lv': row.level }"
                    data-type="file"
                    :data-path="row.file.path"
                    :data-folder="row.file.folder"
                    :aria-selected="isSelected('file', row.file.path)"
                    :file="row.file"
                    :renaming="renaming === row.file.path"
                    :with-folder="flat"
                    :can-drag="broadcast.online"
                    :can-add="schedule.canEdit"
                    :add-hint="addHint"
                    @skim="skim(row.file, $event)"
                    @pick="selectFile(row.file.path, $event)"
                    @click="clickFile(row.file.path)"
                    @add="schedule.add($event)"
                    @renamed="finishRename({ type: 'file', path: row.file.path }, $event)"
                />

                <div
                    v-else-if="row.type === 'upload'"
                    class="li ld"
                    :style="{ '--lv': row.level }"
                    :data-folder="row.upload.folder"
                >
                    <span class="th" />
                    <span>
                        <b :title="row.upload.name">{{ withoutExtension(row.upload.name) }}</b>
                        <small class="num">{{
                            row.upload.progress === null
                                ? 'В очереди'
                                : `Загрузка ${Math.round(row.upload.progress * 100)}%`
                        }}</small>
                        <progress max="1" :value="row.upload.progress ?? 0" :aria-label="row.upload.name" />
                    </span>
                    <button
                        type="button"
                        :aria-label="`Отменить загрузку: ${row.upload.name}`"
                        @click="media.cancelUpload(row.upload.id)"
                    >
                        ×
                    </button>
                </div>

                <div v-else class="none" :style="{ '--lv': row.level }" :data-folder="row.folder">
                    <template v-if="row.note === 'error'">
                        {{ errorOf(row.folder) }}
                        <button type="button" class="again" @click="retry(row)">{{ TEXTS.retry }}</button>
                    </template>
                    <template v-else>{{ row.note === 'loading' ? 'Загружаем список…' : emptyText(row) }}</template>
                </div>
            </template>
        </div>

        <template v-if="!removal">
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
                    aria-label="Загрузить видео"
                    :title="`Загрузить видео. ${uploadHint}`"
                    :disabled="!canUpload"
                    @click="picker?.click()"
                >
                    <PultIcon name="plus" />
                </button>
                <button
                    v-if="!flat"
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
                    :disabled="!media.selection || !canMove || media.busy !== null"
                    @click="startRename"
                >
                    <PultIcon name="pencil" />
                </button>
                <button
                    type="button"
                    class="sq"
                    :aria-label="TEXTS.remove"
                    :title="TEXTS.remove"
                    :disabled="!media.selection || !can('delete') || media.busy !== null"
                    @click="askRemoval"
                >
                    <PultIcon name="trash" />
                </button>
            </div>
        </template>
        <div v-else class="fask" role="alertdialog" aria-labelledby="media-removal" @keydown.esc.stop="closeRemoval">
            <p id="media-removal" aria-live="polite">{{ removal.text }}</p>
            <div>
                <button ref="refuse" type="button" class="pbtn" @click="closeRemoval">
                    {{ removal.state === 'blocked' ? 'Понятно' : TEXTS.cancel }}
                </button>
                <button v-if="removal.state === 'allowed'" type="button" class="pbtn red" @click="confirmRemoval">
                    {{ TEXTS.remove }}
                </button>
            </div>
        </div>

        <MediaPreview
            v-if="enlarged && selectedFile"
            :file="selectedFile"
            :start="enlarged"
            :files="files"
            :can-add="schedule.canEdit"
            :add-hint="addHint"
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
    .li .th:not(.live) {
        background-color: #1a1a1a;
    }
    .li .th {
        position: relative;
    }
    .li .th i {
        position: absolute;
        inset-block: 0;
        width: 2px;
        margin-left: -1px;
        background: var(--sel);
    }
    .none .again {
        color: var(--ink);
        text-decoration: underline;
        text-underline-offset: 2px;
    }
    @media (pointer: coarse), (max-width: 600px) {
        .li {
            grid-template-columns: 54px 1fr 40px;
        }
        .li button {
            width: 40px;
            height: 40px;
        }
        .li.dir {
            min-height: 40px;
        }
        .vw button,
        .fb button,
        .none .again {
            min-height: 40px;
        }
        .fb .sq {
            width: 40px;
        }
        .fask .pbtn {
            min-height: 40px;
        }
    }
}
</style>
