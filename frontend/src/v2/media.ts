import { MAX_UPLOAD_BYTES, MAX_UPLOAD_GB } from '../composables/uploadRetry.ts'
import { timer } from './format.ts'
import type { FolderContent, MediaFile, MediaFolder } from './types.ts'

/** Предел имени в файловой системе сервера. Русская буква занимает два байта. */
const MAX_NAME_BYTES = 255
const MAX_IMAGE_MB = 50

/** Содержимое папки вместе с тем, чего нет в списке роликов. */
export interface FolderListing extends FolderContent {
    /** Картинки. Длина у них 0. */
    images?: MediaFile[]
    /** Имена всех файлов папки в том порядке, в каком их даёт сервер. */
    names?: string[]
}

export type Folders = Readonly<Record<string, FolderListing | undefined>>
/** Какие файлы показывать. */
export type FileFilter = (file: MediaFile) => boolean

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
    /** Папка пуста, загружается, не открылась или поиск ничего не нашёл. */
    | { type: 'note'; folder: string; note: 'empty' | 'loading' | 'error' | 'nothing' }
)

export interface TreeState {
    folders: Folders
    opened: readonly string[]
    errors: Readonly<Record<string, string | undefined>>
    uploads: readonly UploadItem[]
    /** Без него видны все файлы. */
    suits?: FileFilter
    /** Скрыть папки, в которых нет подходящих файлов. */
    skipEmpty?: boolean
}

export const parentPath = (path: string) => path.split('/').slice(0, -1).join('/')
export const baseName = (path: string) => path.split('/').pop() ?? path
export const withoutExtension = (fileName: string) => fileName.replace(/(.)\.[^.]+$/, '$1')
export const extensionOf = (fileName: string) => /.(\.[^.]+)$/.exec(fileName)?.[1] ?? ''

const NO_FILES: FolderListing = { folders: [], files: [] }
const PICTURE = /\.(png|jpe?g|webp)$/i
/** Что «Загрузить» принимает кроме видео. */
export const PICTURE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp']

export const isPicture = ({ fileName }: Pick<MediaFile, 'fileName'>) => PICTURE.test(fileName)
export const isClip: FileFilter = (file) => !isPicture(file)

/** «PNG», «JPG» или «WEBP». */
export const pictureFormat = ({ fileName }: Pick<MediaFile, 'fileName'>) =>
    extensionOf(fileName).slice(1).toUpperCase().replace('JPEG', 'JPG')

/** Картинки папки `folder` из имён её файлов. */
export function picturesOf(folder: string, names: readonly string[]): MediaFile[] {
    return names
        .filter((fileName) => isPicture({ fileName }))
        .map((fileName) => ({
            path: folder ? `${folder}/${fileName}` : fileName,
            name: withoutExtension(fileName),
            fileName,
            folder,
            duration: 0,
        }))
}

/** Ролики и картинки папки в порядке сервера. */
function filesOf({ files, images = [], names = [] }: FolderListing): MediaFile[] {
    if (!images.length) return files
    const places = new Map(names.map((name, index) => [name, index]))
    const placeOf = ({ fileName }: MediaFile) => places.get(fileName) ?? names.length

    return [...files, ...images].sort((a, b) => placeOf(a) - placeOf(b))
}

/** Файлы из всех загруженных папок, по имени. */
export function listFiles(folders: Folders, suits: FileFilter = () => true): MediaFile[] {
    return Object.values(folders)
        .flatMap((content) => (content ? filesOf(content).filter(suits) : []))
        .sort((a, b) => a.name.localeCompare(b.name, 'ru', { numeric: true }))
}

const searchKey = (text: string) => text.normalize('NFC').toLowerCase().replaceAll('ё', 'е').trim()

/** Файлы, в имени которых есть `query`. Регистр не важен, «е» и «ё» равны. */
export function findFiles(files: readonly MediaFile[], query: string): MediaFile[] {
    const wanted = searchKey(query)

    return files.filter(({ name }) => searchKey(name).includes(wanted))
}

/** Все папки внутри `path` вместе с ней самой, из тех, что уже загружены. */
export function subtree(folders: Folders, path: string): string[] {
    return [path, ...(folders[path]?.folders ?? []).flatMap((folder) => subtree(folders, folder.path))]
}

/** Сколько роликов или других подходящих файлов в папке и во всех вложенных. `null` — загружено ещё не всё. */
export function countFiles(folders: Folders, path: string, suits: FileFilter = isClip): number | null {
    let total = 0

    for (const item of subtree(folders, path)) {
        const content = folders[item]
        if (!content) return null
        total += filesOf(content).filter(suits).length
    }
    return total
}

/** Последствие удаления папки: в ней бывают и файлы, которых нет в списке. Пустая строка — папка пуста. */
export function folderLoss(folders: Folders, path: string) {
    const count = subtree(folders, path).reduce((sum, item) => sum + (folders[item]?.names?.length ?? 0), 0)
    if (!count) return ''
    const form = new Intl.PluralRules('ru').select(count)
    const word = form === 'one' ? 'файл' : form === 'few' ? 'файла' : 'файлов'

    return `В папке ${count} ${word}. Вернуть ${count === 1 ? 'его' : 'их'} будет нельзя.`
}

/** Чего не хватает списку из всех папок. `null` — загружено всё. */
function missing({ folders, errors }: TreeState): 'error' | 'loading' | null {
    if (countFiles(folders, '') !== null) return null
    return Object.keys(errors).length ? 'error' : 'loading'
}

function noteRow(folder: string, note: (MediaRow & { type: 'note' })['note'], level = 0): MediaRow {
    return { type: 'note', key: `note:${folder}`, level, folder, note }
}

export function treeRows(state: TreeState, path = '', level = 0): MediaRow[] {
    const { suits = () => true, skipEmpty = false } = state
    const content = state.folders[path]
    const uploads = state.uploads
        .filter((upload) => upload.folder === path)
        .map((upload): MediaRow => ({ type: 'upload', key: `upload:${upload.id}`, level, upload }))
    const noteLevel = Math.max(0, level - 1)

    if (!content) return [noteRow(path, state.errors[path] ? 'error' : 'loading', noteLevel), ...uploads]
    const hasFiles = (folder: MediaFolder) =>
        subtree(state.folders, folder.path).some((item) => filesOf(state.folders[item] ?? NO_FILES).some(suits))
    const rows = [
        ...content.folders
            .filter((folder) => !skipEmpty || hasFiles(folder))
            .flatMap((folder): MediaRow[] => {
                const opened = state.opened.includes(folder.path)
                const count = countFiles(state.folders, folder.path, suits)

                return [
                    { type: 'folder', key: `folder:${folder.path}`, level, folder, opened, count },
                    ...(opened ? treeRows(state, folder.path, level + 1) : []),
                ]
            }),
        ...filesOf(content)
            .filter(suits)
            .map((file): MediaRow => ({ type: 'file', key: `file:${file.path}`, level, file })),
        ...uploads,
    ]
    // Подходящие файлы могут найтись и в папках, которые ещё не загружены: сами эти папки не видны.
    const note = (skipEmpty && !path && missing(state)) || (rows.length ? null : 'empty')

    return note ? [...rows, noteRow(path, note, noteLevel)] : rows
}

/** Файлы без папок: сначала загрузки, потом `files` в готовом порядке. `none` — что написать, если их нет. */
export function flatRows(
    state: TreeState,
    files: readonly MediaFile[],
    none: 'empty' | 'nothing' = 'empty',
): MediaRow[] {
    const rows: MediaRow[] = [
        ...state.uploads.map((upload): MediaRow => ({ type: 'upload', key: `upload:${upload.id}`, level: 0, upload })),
        ...files.map((file): MediaRow => ({ type: 'file', key: `file:${file.path}`, level: 0, file })),
    ]
    const note = missing(state) ?? (rows.length ? null : none)

    return note ? [...rows, noteRow('', note)] : rows
}

/** Почему так назвать нельзя, пустая строка — можно. */
export function nameProblem(fileName: string) {
    if (/[/\\]/.test(fileName)) return 'В имени нельзя ставить / и \\'
    // Имена с точкой в начале сервер считает скрытыми и не показывает.
    if (fileName.startsWith('.')) return 'Имя не может начинаться с точки'
    if (new TextEncoder().encode(fileName).length > MAX_NAME_BYTES) return 'Слишком длинное имя'
    return ''
}

/** Знаки, которые сервер молча вырезает из имени при загрузке, без косой черты: с ней имя не принимаем. */
const DROPPED = /[?<>:*|"\x00-\x1f\x80-\x9f]/g

/** Тот же файл под именем, которое он получит на сервере. */
export function serverFile(file: File): File {
    const name = file.name.replace(DROPPED, '')

    return name === file.name ? file : new File([file], name, { type: file.type, lastModified: file.lastModified })
}

/** Есть ли в папке другой файл или папка, которые на экране выглядят так же. `except` — путь того, что переименовывают. */
export function isTaken(
    { folders, files, images = [] }: FolderListing,
    fileName: string,
    isFolder: boolean,
    except = '',
) {
    const wanted = (isFolder ? fileName : withoutExtension(fileName)).toLowerCase()
    const list = isFolder ? folders : isPicture({ fileName }) ? images : files

    return (
        list.some((item) => item.path !== except && item.name.toLowerCase() === wanted) ||
        [...folders, ...files, ...images].some((item) => item.path !== except && baseName(item.path) === fileName)
    )
}

/** «Новая папка», «Новая папка 2» — первое свободное имя. */
export function freeFolderName(content: FolderListing) {
    const base = 'Новая папка'
    let name = base

    for (let number = 2; isTaken(content, name, true); number++) name = `${base} ${number}`
    return name
}

/** Почему файл не загрузить, пустая строка — можно. Ролик, которого сервер не видит в списке, загружать незачем. */
export function uploadProblem(file: { name: string; type: string; size: number }, extensions: readonly string[]) {
    const extension = extensionOf(file.name).slice(1).toLowerCase()

    if (isPicture({ fileName: file.name })) {
        return file.size > MAX_IMAGE_MB * 1024 ** 2 ? `больше ${MAX_IMAGE_MB} МБ` : ''
    }
    if (!file.type.startsWith('video/') && !/^(mkv|mp4|mov|ts|webm)$/.test(extension)) {
        return 'не подходит, нужно видео или картинка PNG, JPG, WebP'
    }
    if (extensions.length && !extensions.includes(extension)) return `не подходит, нужен ${extensions.join(', ')}`
    if (file.size > MAX_UPLOAD_BYTES) return `больше ${MAX_UPLOAD_GB} ГБ, сервер не примет`
    return ''
}

/** Форматы, которые принимает «Загрузить картинку». */
export const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp']

/** Почему картинка не подходит, пустая строка — подходит. `wrongType` — свой текст про формат. */
export function imageProblem(
    { name, type, size }: { name: string; type: string; size: number },
    wrongType = `«${name}» не подходит, нужен JPG, PNG или WebP`,
) {
    if (!IMAGE_TYPES.includes(type)) return wrongType
    if (size > MAX_IMAGE_MB * 1024 ** 2) return `«${name}» больше ${MAX_IMAGE_MB} МБ`
    const problem = nameProblem(name)

    return problem && `«${name}»: ${problem}`
}

/** «фото.jpg», «фото 2.jpg» — первое имя, которого в папке ещё нет. */
export function freeImageName(fileName: string, taken: readonly string[], extension = '.jpg') {
    const base = withoutExtension(fileName)
    const used = new Set(taken.map((name) => withoutExtension(name).toLowerCase()))
    let name = base

    for (let number = 2; used.has(name.toLowerCase()); number++) name = `${base} ${number}`
    return `${name}${extension}`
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
