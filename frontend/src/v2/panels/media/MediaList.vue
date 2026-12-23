<script setup lang="ts">
import { computed, nextTick, ref, useTemplateRef, watch } from 'vue'

import {
    extensionOf,
    type FileFilter,
    findFiles,
    flatRows,
    isPicture,
    listFiles,
    type MediaRow,
    parentPath,
    treeRows,
    type TreeState,
    withoutExtension,
} from '../../media'
import PultIcon from '../../PultIcon.vue'
import { isInside } from '../../schedule'
import { type MediaSelection, useMedia } from '../../stores/media'
import { TEXTS } from '../../texts'
import type { ClipSource, MediaFile, MediaFolder } from '../../types'
import { drag, startDrag } from '../../useDrag'
import FileRow from './FileRow.vue'
import NameInput from './NameInput.vue'

/**
 * Файлы «Медиа»: поиск, папки, «Все файлы». Файлы общие на весь пульт, вид, раскрытые папки, поиск и выбор — свои у
 * каждого списка. Общего корня у вёрстки нет, раскладку задаёт родитель.
 */
const props = defineProps<{
    /** Какие файлы показывать. Без него — все. */
    suits?: FileFilter
    /** Скрыть папки, в которых подходящих файлов нет. */
    skipEmpty?: boolean
    /** Нажатие по файлу его берёт, а папку только раскрывает. Без него нажатие выбирает и снимает выбор. */
    picking?: boolean
    /** Кнопка «+» у роликов. */
    add?: { allowed: boolean; hint: (duration: number) => string }
    canRename?: boolean
    dragFiles?: boolean
    dragFolders?: boolean
    /** Показывать файлы, которые сейчас загружаются. */
    uploads?: boolean
    /** Место плеера в выбранном ролике, секунды. */
    playhead?: number
    /** Папка под указателем, корень — пустая строка. `undefined` — сюда ничего не бросают. */
    over?: string | null
    /** Подпись списка для диктора. */
    label?: string
    /** Что написать, когда файлов нет. */
    emptyText?: string
}>()
const emit = defineEmits<{
    /** Файл выбрали: нажатием или с места `seconds` на миниатюре. */
    pick: [file: MediaFile, seconds: number]
    /** Пробел на ролике. */
    play: [file: MediaFile]
    add: [clip: ClipSource]
    /** Delete на выбранной строке. */
    remove: []
}>()
const selection = defineModel<MediaSelection | null>('selection', { default: null })
const view = defineModel<'folders' | 'all'>('view', { default: 'folders' })

const media = useMedia()
const box = useTemplateRef('box')
const opened = ref<string[]>([])
const search = ref('')
const renaming = ref<string | null>(null)

const searching = computed(() => search.value.trim() !== '')
/** На экране файлы без папок. */
const flat = computed(() => view.value === 'all' || searching.value)
const rows = computed(() => {
    const { suits, skipEmpty } = props
    const { folders, errors } = media
    const uploads = props.uploads && !searching.value ? media.uploads : []
    const state: TreeState = { folders, errors, uploads, opened: opened.value, suits, skipEmpty }

    if (!flat.value) return treeRows(state)
    const files = listFiles(folders, suits)
    return searching.value ? flatRows(state, findFiles(files, search.value), 'nothing') : flatRows(state, files)
})
const files = computed(() => rows.value.flatMap((row) => (row.type === 'file' ? [row.file] : [])))
const selectionShown = computed(() => files.value.some(({ path }) => isSelected('file', path)))

function isSelected(type: MediaSelection['type'], path: string) {
    return selection.value?.type === type && selection.value.path === path
}

function clickFolder({ path }: MediaFolder) {
    // Первое нажатие выбирает и раскрывает, закрывает только нажатие по уже выбранной.
    if (props.picking || isSelected('folder', path) || !opened.value.includes(path)) toggle(path)
    if (!props.picking) selection.value = { type: 'folder', path }
}

function clickFile(file: MediaFile) {
    if (!props.picking && isSelected('file', file.path)) selection.value = null
    else pick(file)
}

function pick(file: MediaFile, seconds = 0) {
    selection.value = { type: 'file', path: file.path }
    emit('pick', file, seconds)
}

// Папки и вид

function toggle(path: string) {
    if (opened.value.includes(path)) {
        opened.value = opened.value.filter((item) => item !== path)
        return
    }
    opened.value.push(path)
    void media.load(path)
}

/** Раскрывает папку вместе с родителями. */
function openFolder(path: string) {
    for (let item = path; item; item = parentPath(item)) if (!opened.value.includes(item)) toggle(item)
}

async function setView(next: 'folders' | 'all') {
    if (view.value === next) return
    renaming.value = null
    view.value = next
    if (next === 'all') {
        if (selection.value?.type === 'folder') selection.value = null
        void media.loadAll()
    } else if (selection.value) openFolder(parentPath(selection.value.path))
    await nextTick()
    const selected = box.value?.querySelector('[aria-selected="true"]')

    if (selected) selected.scrollIntoView({ block: 'nearest' })
    else box.value?.scrollTo({ top: 0 })
}

/** Показывает файл или папку, даже если их закрывал поиск или свёрнутая папка. */
async function show(path: string) {
    search.value = ''
    if (view.value === 'folders') openFolder(parentPath(path))
    await scrollToRow(path)
}

function rowOf(path: string | undefined) {
    return [...(box.value?.querySelectorAll<HTMLElement>('[data-path]') ?? [])].find(
        (item) => item.dataset.path === path,
    )
}
async function scrollToRow(path: string) {
    await nextTick()
    rowOf(path)?.scrollIntoView({ block: 'nearest' })
}
async function focusRow(path: string | undefined) {
    await nextTick()
    rowOf(path)?.focus()
}

// Имя

function startRename() {
    if (selection.value && props.canRename && media.busy === null) renaming.value = selection.value.path
}

async function finishRename(item: MediaSelection, name: string | null) {
    renaming.value = null
    if (name !== null) {
        const path = await media.rename(item, item.type === 'file' ? name + extensionOf(item.path) : name)
        if (path !== false) selection.value = { type: item.type, path }
    }
    // Пока имя сохранялось, могли начать другое дело.
    if (document.activeElement === document.body) await focusRow(selection.value?.path)
}

// Клавиши

function focusNext(from: HTMLElement | null, step: number) {
    const all = [...(box.value?.querySelectorAll<HTMLElement>('.li[tabindex]') ?? [])]

    all[from ? all.indexOf(from) + step : 0]?.focus()
}

function onKeydown(event: KeyboardEvent) {
    const row = event.target as HTMLElement
    if (!row.matches('.li') || drag.item) return
    const { path, type } = row.dataset
    const file = files.value.find((item) => item.path === path)

    if (event.key === ' ' && file && !props.picking && !isPicture(file)) {
        if (!event.repeat) emit('play', file)
    } else if (event.key === 'Enter' || event.key === ' ') row.click()
    else if (event.key === 'Escape' && !props.picking) selection.value = null
    else if (event.key === 'ArrowDown') focusNext(row, 1)
    else if (event.key === 'ArrowUp') focusNext(row, -1)
    else if (['F2', 'Delete', 'Backspace'].includes(event.key)) {
        // Delete и Backspace на таймлайне убирают ролик, сюда это относиться не должно.
        event.stopPropagation()
        if (path === undefined || props.picking) return
        selection.value = { type: type as MediaSelection['type'], path }
        if (event.key === 'F2') startRename()
        else emit('remove')
    } else return
    event.preventDefault()
}

function onSearchKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape' && search.value) {
        // Иначе тот же Esc закрыл бы окно, в котором стоит список.
        event.stopPropagation()
        search.value = ''
    } else if (event.key === 'ArrowDown') focusNext(null, 0)
    // Ввод отправил бы форму окна, в котором стоит список.
    else if (event.key !== 'Enter') return
    event.preventDefault()
}

function dragFolder(event: PointerEvent, { path, name }: MediaFolder) {
    if (props.dragFolders && !(event.target as HTMLElement).closest('input')) {
        startDrag(event, { type: 'folder', path, name })
    }
}

watch(search, () => {
    renaming.value = null
    box.value?.scrollTo({ top: 0 })
})
watch(
    () => media.channel,
    () => {
        opened.value = []
        search.value = ''
        selection.value = renaming.value = null
    },
)
watch(
    () => media.relocation,
    (change) => {
        if (!change) return
        const { from, to } = change
        const moved = (path: string) => (isInside(path, from) ? to !== null && to + path.slice(from.length) : path)
        const path = selection.value && moved(selection.value.path)

        opened.value = opened.value.map(moved).filter((item) => item !== false)
        if (selection.value && path !== selection.value.path) {
            selection.value = path ? { type: selection.value.type, path } : null
        }
    },
    // Обновление одной папки может убрать сразу несколько вложенных, пропустить нельзя ни одну.
    { flush: 'sync' },
)
watch(
    selectionShown,
    (shown) => {
        if (shown && selection.value) void scrollToRow(selection.value.path)
    },
    { immediate: true },
)
watch(
    () => (props.uploads ? media.uploads.length : 0),
    async (count, before) => {
        if (count <= before) return
        openFolder(media.uploads.at(-1)!.folder)
        await nextTick()
        box.value?.querySelector('.ld:last-of-type, .ld')?.scrollIntoView({ block: 'nearest' })
    },
)

function retry({ folder }: { folder: string }) {
    void (flat.value || props.skipEmpty ? media.loadAll() : media.load(folder))
}
function noteText({ note, folder }: MediaRow & { type: 'note' }) {
    if (note === 'error') return media.errors[folder] ?? Object.values(media.errors)[0]
    if (note === 'loading') return 'Загружаем список…'
    if (note === 'nothing') return 'Ничего не найдено'
    return folder && props.over !== undefined ? 'Перетащите ролик сюда' : (props.emptyText ?? 'Роликов пока нет')
}

defineExpose({ box, files, flat, openFolder, show, scrollToRow, focusRow, startRename })
</script>
<template>
    <input
        v-model="search"
        type="search"
        class="lq"
        placeholder="Поиск по имени"
        aria-label="Поиск по имени файла"
        autocomplete="off"
        @keydown="onSearchKeydown"
    />
    <div class="vw" role="group" aria-label="Вид списка">
        <button type="button" :aria-pressed="view === 'folders'" @click="setView('folders')">
            <PultIcon name="folders" />Папки
        </button>
        <button type="button" :aria-pressed="view === 'all'" @click="setView('all')">
            <PultIcon name="list" />Все файлы
        </button>
    </div>

    <!-- Место между переключателем и списком. -->
    <slot name="between" />

    <div
        ref="box"
        class="mlist"
        :class="{ over: over === '' }"
        role="listbox"
        :aria-label="label ?? (flat ? 'Все файлы' : 'Папки и ролики')"
        :data-drop="over === undefined ? undefined : 'folder'"
        @click.self="!picking && (selection = null)"
        @keydown="onKeydown"
    >
        <!-- Свои строки над файлами. -->
        <slot v-if="!searching" name="first" />

        <template v-for="row in rows" :key="row.key">
            <div
                v-if="row.type === 'folder'"
                class="li dir"
                :class="{
                    op: row.opened,
                    over: over === row.folder.path,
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
                :can-drag="dragFiles"
                :add="add && { allowed: add.allowed, hint: add.hint(row.file.duration) }"
                :playhead="isSelected('file', row.file.path) ? (playhead ?? null) : null"
                @pick="pick(row.file, $event)"
                @click="clickFile(row.file)"
                @add="emit('add', $event)"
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
                {{ noteText(row) }}
                <button v-if="row.note === 'error'" type="button" class="again" @click="retry(row)">
                    {{ TEXTS.retry }}
                </button>
            </div>
        </template>
    </div>
</template>
<style>
.pult .mlist {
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
    .li.wide {
        grid-template-columns: 54px 1fr;
    }
    /* Картинку видно целиком, какой бы формы она ни была. */
    .li.img .th {
        background-size: contain;
        background-repeat: no-repeat;
    }
    .none .again {
        color: var(--ink);
        text-decoration: underline;
        text-underline-offset: 2px;
    }
    @media (pointer: coarse), (max-width: 600px) {
        .li:not(.wide, .dir) {
            grid-template-columns: 54px 1fr 40px;
        }
        .li button {
            width: 40px;
            height: 40px;
        }
        .li.dir {
            min-height: 40px;
        }
        .none .again {
            min-height: 40px;
        }
    }
}
@media (pointer: coarse), (max-width: 600px) {
    .pult .vw button {
        min-height: 40px;
    }
}
</style>
