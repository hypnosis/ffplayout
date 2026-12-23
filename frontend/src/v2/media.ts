import { MAX_UPLOAD_BYTES, MAX_UPLOAD_GB } from '../composables/uploadRetry.ts'
import { timer } from './format.ts'
import type { FolderContent, MediaFile, MediaFolder } from './types.ts'

/** Предел имени в файловой системе сервера. Русская буква занимает два байта. */
const MAX_NAME_BYTES = 255

export type Folders = Readonly<Record<string, FolderContent | undefined>>

export interface UploadItem {
    id: number
    /** Имя файла с расширением. */
    name: string
    folder: string
    /** Доля от 0 до 1, `null` — ждёт очереди. */
    progress: number | null
}

/** Строка списка «Медиа». */
export type MediaRow = { key: string; level: number } & (
    | { type: 'folder'; folder: MediaFolder; opened: boolean; count: number | null }
    | { type: 'file'; file: MediaFile }
    | { type: 'upload'; upload: UploadItem }
    /** Папка пуста, загружается или не открылась. */
    | { type: 'note'; folder: string; note: 'empty' | 'loading' | 'error' }
)

export interface TreeState {
    folders: Folders
    opened: readonly string[]
    errors: Readonly<Record<string, string | undefined>>
    uploads: readonly UploadItem[]
}

export const parentPath = (path: string) => path.split('/').slice(0, -1).join('/')
export const baseName = (path: string) => path.split('/').pop() ?? path
export const withoutExtension = (fileName: string) => fileName.replace(/(.)\.[^.]+$/, '$1')
export const extensionOf = (fileName: string) => /.(\.[^.]+)$/.exec(fileName)?.[1] ?? ''

/** Все папки внутри `path` вместе с ней самой, из тех, что уже загружены. */
export function subtree(folders: Folders, path: string): string[] {
    return [path, ...(folders[path]?.folders ?? []).flatMap((folder) => subtree(folders, folder.path))]
}

/** Сколько роликов в папке и во всех вложенных. `null` — загружено ещё не всё. */
export function countFiles(folders: Folders, path: string): number | null {
    let total = 0

    for (const item of subtree(folders, path)) {
        const content = folders[item]
        if (!content) return null
        total += content.files.length
    }
    return total
}

export function treeRows(state: TreeState, path = '', level = 0): MediaRow[] {
    const content = state.folders[path]
    const uploads = state.uploads
        .filter((upload) => upload.folder === path)
        .map((upload): MediaRow => ({ type: 'upload', key: `upload:${upload.id}`, level, upload }))
    const note = (kind: 'empty' | 'loading' | 'error'): MediaRow[] => [
        { type: 'note', key: `note:${path}`, level: Math.max(0, level - 1), folder: path, note: kind },
    ]

    if (!content) return [...note(state.errors[path] ? 'error' : 'loading'), ...uploads]
    const rows = [
        ...content.folders.flatMap((folder): MediaRow[] => {
            const opened = state.opened.includes(folder.path)
            const count = countFiles(state.folders, folder.path)

            return [
                { type: 'folder', key: `folder:${folder.path}`, level, folder, opened, count },
                ...(opened ? treeRows(state, folder.path, level + 1) : []),
            ]
        }),
        ...content.files.map((file): MediaRow => ({ type: 'file', key: `file:${file.path}`, level, file })),
        ...uploads,
    ]

    return rows.length ? rows : note('empty')
}

/** Вид «Все файлы»: сначала загрузки, потом `files` в готовом порядке. */
export function flatRows(state: TreeState, files: readonly MediaFile[]): MediaRow[] {
    const complete = countFiles(state.folders, '') !== null
    const failed = Object.keys(state.errors).length > 0
    const rows: MediaRow[] = [
        ...state.uploads.map((upload): MediaRow => ({ type: 'upload', key: `upload:${upload.id}`, level: 0, upload })),
        ...files.map((file): MediaRow => ({ type: 'file', key: `file:${file.path}`, level: 0, file })),
    ]
    const note = !complete ? (failed ? 'error' : 'loading') : rows.length ? null : 'empty'

    return note ? [...rows, { type: 'note', key: 'note:', level: 0, folder: '', note }] : rows
}

/** Почему так назвать нельзя, пустая строка — можно. */
export function nameProblem(fileName: string) {
    if (/[/\\]/.test(fileName)) return 'В имени нельзя ставить / и \\'
    // Имена с точкой в начале сервер считает скрытыми и не показывает.
    if (fileName.startsWith('.')) return 'Имя не может начинаться с точки'
    if (new TextEncoder().encode(fileName).length > MAX_NAME_BYTES) return 'Слишком длинное имя'
    return ''
}

/** Есть ли в папке другой файл или папка, которые на экране выглядят так же. `except` — путь того, что переименовывают. */
export function isTaken({ folders, files }: FolderContent, fileName: string, isFolder: boolean, except = '') {
    const wanted = (isFolder ? fileName : withoutExtension(fileName)).toLowerCase()
    const list = isFolder ? folders : files

    return (
        list.some((item) => item.path !== except && item.name.toLowerCase() === wanted) ||
        [...folders, ...files].some((item) => item.path !== except && baseName(item.path) === fileName)
    )
}

/** «Новая папка», «Новая папка 2» — первое свободное имя. */
export function freeFolderName(content: FolderContent) {
    const base = 'Новая папка'
    let name = base

    for (let number = 2; isTaken(content, name, true); number++) name = `${base} ${number}`
    return name
}

/** Файлы, которых сервер не видит в списке, загружать незачем: `mov` пропал бы сразу после загрузки. */
export function uploadProblem(file: { name: string; type: string; size: number }, extensions: readonly string[]) {
    const extension = extensionOf(file.name).slice(1).toLowerCase()

    if (!file.type.startsWith('video/') && !/^(mkv|mp4|mov|ts|webm)$/.test(extension)) return 'не видео'
    if (extensions.length && !extensions.includes(extension)) return `не подходит, нужен ${extensions.join(', ')}`
    if (file.size > MAX_UPLOAD_BYTES) return `больше ${MAX_UPLOAD_GB} ГБ, сервер не примет`
    return ''
}

const MAX_IMAGE_MB = 50
/** Форматы, которые принимает «Загрузить картинку». */
export const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp']

export function imageProblem({ name, type, size }: { name: string; type: string; size: number }) {
    if (!IMAGE_TYPES.includes(type)) return `«${name}» не подходит, нужен JPG, PNG или WebP`
    if (size > MAX_IMAGE_MB * 1024 ** 2) return `«${name}» больше ${MAX_IMAGE_MB} МБ`
    const problem = nameProblem(name)

    return problem && `«${name}»: ${problem}`
}

/** «фото.jpg», «фото 2.jpg» — первое имя, которого в папке ещё нет. */
export function freeImageName(fileName: string, taken: readonly string[]) {
    const base = withoutExtension(fileName)
    const used = new Set(taken.map((name) => withoutExtension(name).toLowerCase()))
    let name = base

    for (let number = 2; used.has(name.toLowerCase()); number++) name = `${base} ${number}`
    return `${name}.jpg`
}

/** «1:30» до часа, «2:10:05» дальше. */
export function durationText(seconds: number) {
    return timer(Math.round(seconds)).replace(/^0:0?/, '')
}

/** Размер файла и длина ролика, при которой его измерили. Длина сменилась — под тем же именем лежит другой файл. */
export type Sizes = Record<string, { duration: number; bytes: number } | undefined>

export function sizeOf(sizes: Sizes, { path, duration }: MediaFile) {
    const known = sizes[path]

    return known?.duration === duration ? known.bytes : null
}

/** Сколько места занимают ролики. `null` — известны ещё не все папки или размеры. */
export function totalBytes(folders: Folders, sizes: Sizes): number | null {
    if (countFiles(folders, '') === null) return null
    let total = 0

    for (const path of subtree(folders, '')) {
        for (const file of folders[path]!.files) {
            const bytes = sizeOf(sizes, file)
            if (bytes === null) return null
            total += bytes
        }
    }
    return total
}
