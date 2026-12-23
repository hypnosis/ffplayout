import { defineStore } from 'pinia'

import { useConfig } from '@/stores/config'
import * as api from '../api'
import { dayName } from '../format'
import {
    baseName,
    freeFolderName,
    isTaken,
    nameProblem,
    parentPath,
    sizeOf,
    type Sizes,
    subtree,
    totalBytes,
    type UploadItem,
    uploadProblem,
    withoutExtension,
} from '../media'
import { displayName, isInside, relativeSource } from '../schedule'
import type { ClipSource, FolderContent, MediaFile, Permissions } from '../types'
import { forgetStrips } from '../useStrip'
import { useBroadcast } from './broadcast'
import { useSchedule } from './schedule'
import { usePultUi } from './ui'

const PROGRESS_MS = 250
/** Сервер принимает не больше 16 запросов в секунду на всю страницу, обход папок не должен занять их все. */
const PAUSE_MS = 100
/** Размеры собираются тихо, в стороне от остальных запросов: не чаще трёх в секунду. */
const MEASURE_PAUSE_MS = 330
const MEASURE_RETRY_MS = 60_000

export interface MediaSelection {
    type: 'file' | 'folder'
    path: string
}

/** Файлы, которые ждут загрузки, и загрузка, которая идёт сейчас. */
const waiting = new Map<number, File>()
let active: { id: number; upload: api.Upload } | undefined
let lastUpload = 0
let session = 0
let walking = false
let measuring = false
let measureTimer: ReturnType<typeof setTimeout> | undefined
/** Файлы, размер которых узнать не вышло. Следующая попытка — через минуту. */
const unmeasured = new Set<string>()

const pause = (delay = PAUSE_MS) => new Promise((resolve) => setTimeout(resolve, delay))
const sizesKey = (channel: number) => `pult-media-sizes-${channel}`

function readSizes(channel: number): Sizes {
    try {
        return JSON.parse(localStorage.getItem(sizesKey(channel)) ?? '{}')
    } catch {
        return {}
    }
}
const labelOf = ({ type, path }: MediaSelection) =>
    type === 'folder' ? baseName(path) : withoutExtension(baseName(path))

export function toClipSource({ path, name, duration }: MediaFile): ClipSource {
    return { source: path, name, duration, kind: 'clip' }
}

export const useMedia = defineStore('pult-media', {
    state: () => ({
        channel: null as number | null,
        view: 'folders' as 'folders' | 'all',
        /** Загруженные папки по пути, корень — пустая строка. */
        folders: {} as Record<string, FolderContent>,
        errors: {} as Record<string, string>,
        opened: [] as string[],
        selection: null as MediaSelection | null,
        uploads: [] as UploadItem[],
        /** Путь, который сейчас переносится или удаляется. */
        busy: null as string | null,
        /** Логотип, который сейчас накладывается на эфир. Пустая строка — логотип выключен. */
        logo: '',
        sizes: {} as Sizes,
    }),

    getters: {
        /** Все файлы из загруженных папок, по имени. */
        allFiles: (state): MediaFile[] =>
            Object.values(state.folders)
                .flatMap((folder) => folder.files)
                .sort((a, b) => a.name.localeCompare(b.name, 'ru', { numeric: true })),
        /** Папка, куда попадут загрузка и новая папка. */
        targetFolder: (state): string => {
            if (!state.selection) return ''
            return state.selection.type === 'folder' ? state.selection.path : parentPath(state.selection.path)
        },
        /** Сколько байт занимают ролики. `null` — посчитано ещё не всё. */
        usedBytes: (state): number | null =>
            Object.keys(state.errors).length ? null : totalBytes(state.folders, state.sizes),
        rights: (): Permissions['media'] | undefined => useConfig().permissions?.media,
        /** Расширения, которые сервер показывает в списке. */
        extensions: (): string[] => useConfig().playout.storage?.extensions ?? [],
    },

    actions: {
        /** Вызывает только V2View при входе и смене канала. */
        open(channel: number) {
            // Вернулись из старого интерфейса: загрузка могла ещё идти, прерывать её нельзя.
            if (this.channel !== channel) {
                session++
                walking = false
                active?.upload.cancel()
                waiting.clear()
                measuring = false
                clearTimeout(measureTimer)
                unmeasured.clear()
                this.$reset()
                this.channel = channel
                this.sizes = readSizes(channel)
            }
            void this.loadAll()
        },

        async load(path: string) {
            const own = session

            delete this.errors[path]
            try {
                const content = await api.browse(this.channel!, path)
                if (own !== session) return
                const { extensions } = this
                const shown = (file: MediaFile) =>
                    !extensions.length || extensions.some((item) => file.fileName.toLowerCase().endsWith(`.${item}`))
                const gone = (this.folders[path]?.folders ?? []).filter(
                    (old) => !content.folders.some((folder) => folder.path === old.path),
                )

                gone.forEach((folder) => this.forget(folder.path))
                this.folders[path] = { folders: content.folders, files: content.files.filter(shown) }
                void this.measure()
            } catch (error) {
                if (own === session) this.errors[path] = api.errorText(error)
            }
        },

        /** Узнаёт размеры роликов по одному, пока не узнает все. */
        async measure() {
            if (measuring) return
            const own = session
            const next = () =>
                Object.values(this.folders)
                    .flatMap((folder) => folder.files)
                    .find((file) => !unmeasured.has(file.path) && sizeOf(this.sizes, file) === null)

            measuring = true
            for (let file = next(); file; file = next()) {
                const { path, duration } = file

                try {
                    const bytes = await api.getFileSize(this.channel!, path)
                    if (own !== session) return
                    this.sizes[path] = { duration, bytes }
                    this.saveSizes()
                } catch (error) {
                    if (own !== session) return
                    unmeasured.add(path)
                    clearTimeout(measureTimer)
                    measureTimer = setTimeout(() => {
                        unmeasured.clear()
                        void this.measure()
                    }, MEASURE_RETRY_MS)
                    // Файл удалили в другом окне: список папки устарел.
                    if (api.isStatus(error, 404)) void this.load(parentPath(path))
                    // Сервер не отвечает: остальные файлы сейчас спрашивать незачем.
                    if (error instanceof TypeError) break
                }
                await pause(MEASURE_PAUSE_MS)
                if (own !== session) return
            }
            measuring = false
        },
        saveSizes() {
            try {
                localStorage.setItem(sizesKey(this.channel!), JSON.stringify(this.sizes))
            } catch {
                // Место в браузере кончилось: размеры просто посчитаются заново в другой раз.
            }
        },

        toggle(path: string) {
            if (this.opened.includes(path)) {
                this.opened = this.opened.filter((item) => item !== path)
                return
            }
            this.opened.push(path)
            void this.load(path)
        },

        /** Раскрывает папку вместе с родителями. */
        reveal(path: string) {
            for (let item = path; item; item = parentPath(item)) if (!this.opened.includes(item)) this.toggle(item)
        },

        /** Обходит папку со всеми вложенными. */
        async walk(root: string) {
            const own = session
            const queue = [root]

            // Папки по одной: сервер ограничивает число запросов в секунду.
            for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
                await this.load(path)
                await pause()
                if (own !== session) return
                queue.push(...(this.folders[path]?.folders ?? []).map((folder) => folder.path))
            }
        },
        /** Обходит всё хранилище: нужно для счётчиков и вида «Все файлы». */
        async loadAll() {
            if (walking) return
            const own = session

            walking = true
            await this.walk('')
            if (own === session) walking = false
        },

        setView(view: 'folders' | 'all') {
            const { selection } = this

            this.view = view
            if (view === 'all') {
                if (selection?.type === 'folder') this.selection = null
                void this.loadAll()
            } else if (selection) this.reveal(parentPath(selection.path))
        },

        /** Выполняет одну правку хранилища за раз. */
        async change(path: string, failure: string, task: () => Promise<boolean>) {
            if (this.busy !== null) return false
            const own = session

            this.busy = path
            try {
                return await task()
            } catch (error) {
                usePultUi().fail(failure, error)
                return false
            } finally {
                if (own === session) this.busy = null
            }
        },
        refuse(reason: string) {
            usePultUi().say(reason, true)
            return false
        },

        /** Свежее содержимое папки: по нему проверяем, свободно ли имя. */
        async fresh(path: string) {
            await this.load(path)
            const content = this.folders[path]
            if (!content || this.errors[path]) throw new Error(this.errors[path] ?? 'папка не открылась')
            return content
        },

        /** Создаёт «Новую папку» и выбирает её. Имя пользователь меняет следующим шагом. */
        createFolder(parent: string) {
            return this.change(parent, 'Папка не создана', async () => {
                const path = api.joinPath(parent, freeFolderName(await this.fresh(parent)))

                await api.createFolder(this.channel!, path)
                await this.load(parent)
                this.reveal(path)
                this.selection = { type: 'folder', path }
                return true
            })
        },

        /** `name` — имя файла с расширением или имя папки. */
        async rename(item: MediaSelection, name: string) {
            const problem = nameProblem(name)

            if (problem) return this.refuse(problem)
            return this.relocate(item, api.joinPath(parentPath(item.path), name), 'Не удалось переименовать')
        },
        /** Переносит файл или папку внутрь `folder`. */
        async moveTo(item: MediaSelection, folder: string) {
            const moved = await this.relocate(item, api.joinPath(folder, baseName(item.path)), 'Не удалось перенести')

            if (moved) this.reveal(folder)
            return moved
        },

        relocate(item: MediaSelection, to: string, failure: string) {
            const { type, path: from } = item
            const parent = parentPath(to)

            if (from === to) return Promise.resolve(true)
            return this.change(from, failure, async () => {
                const schedule = useSchedule()

                if (isInside(parent, from)) return this.refuse('Папку нельзя перенести в неё саму')
                // Совпавшую папку сервер молча использует как место назначения, поэтому проверяем сами.
                if (isTaken(await this.fresh(parent), baseName(to), type === 'folder', from)) {
                    return this.refuse(`Там уже есть «${labelOf({ type, path: to })}»`)
                }
                await this.refreshSchedule()
                if ((await schedule.usesOf(from)).length && !schedule.canWrite) {
                    return this.refuse(`«${labelOf(item)}» стоит в расписании, а менять его нельзя: нет прав`)
                }
                // Файл в эфире, заставку и логотип сервер ищет по старому пути.
                await this.refreshUsage()
                const block = this.blockNow(item)
                if (block) return this.refuse(block)

                await api.renamePath(this.channel!, from, to)
                this.follow(from, to)
                await this.updateSchedule(from, to)
                await this.load(parentPath(from))
                if (parent !== parentPath(from)) await this.load(parent)
                if (type === 'folder') await this.walk(to)
                this.selection = { type, path: to }
                return true
            })
        },

        /** Меняет путь в расписании после переноса на сервере. */
        async updateSchedule(from: string, to: string) {
            const schedule = useSchedule()

            try {
                await schedule.renameSource(from, to)
                // День изменили в другом окне: вместо правки загрузилась новая версия со старым путём.
                if ((await schedule.usesOf(from)).length) await schedule.renameSource(from, to)
            } catch (error) {
                usePultUi().fail('Файл перенесён, но расписание не обновлено', error)
            }
        },

        /** Обновляет уже загруженные дни: их могли изменить в другом окне. */
        async refreshSchedule() {
            const schedule = useSchedule()

            for (const date of Object.keys(schedule.days)) {
                await schedule.refresh(date)
                await pause()
            }
        },

        /** Перечитывает настройки: заставку и логотип могли сменить в другом окне. Не вышло — трогать файлы нельзя. */
        async refreshUsage() {
            const own = session
            const broadcast = useBroadcast()

            try {
                await broadcast.refreshFiller()
                const { add_logo, logo } = (await api.getConfig(this.channel!)).processing
                if (own === session) this.logo = add_logo ? relativeSource(logo, broadcast.storageRoot) : ''
            } catch (error) {
                throw new Error(`не удалось проверить, нужен ли файл эфиру. ${api.errorText(error)}`, { cause: error })
            }
        },

        /** Почему нельзя удалить или перенести, без расписания. Пустая строка — можно. Перед вызовом нужен `refreshUsage`. */
        blockNow({ path }: MediaSelection): string {
            const { current, fillerSource, fillersInUse } = useBroadcast()
            // Заставкой может быть и файл, и папка с файлами.
            const filler = fillersInUse.find((source) => isInside(source, path) || isInside(path, source))

            if (this.isUploadingTo(path)) {
                return 'В папку ещё загружается ролик. Дождитесь окончания или отмените загрузку.'
            }
            if (filler !== undefined) {
                return filler === fillerSource
                    ? `«${displayName(filler)}» сейчас стоит заставкой эфира. Сначала выберите другую в настройках.`
                    : `«${displayName(filler)}» остаётся заставкой до перезапуска эфира.`
            }
            if (this.logo && isInside(this.logo, path)) {
                return `«${baseName(this.logo)}» — логотип канала. Сначала смените или выключите его в настройках.`
            }
            if (current && isInside(current.source, path)) return `«${current.name}» сейчас в эфире.`
            return ''
        },
        /** Почему файл или папку нельзя удалить, пустая строка — можно. */
        async removalBlock(item: MediaSelection): Promise<string> {
            const block = this.blockNow(item)
            if (block) return block
            const schedule = useSchedule()
            const use = (await schedule.usesOf(item.path))[0]

            if (!use) return ''
            const day = dayName(use.date, useBroadcast().today ?? '').toLowerCase()
            const time = schedule.timeText(use.clip.start)
            return `«${use.clip.name}» стоит в эфире: ${day} в ${time}. Сначала уберите его с таймлайна.`
        },

        /** Удаляет насовсем. Вопрос «точно?» задаёт панель. */
        remove(item: MediaSelection) {
            const { type, path } = item

            return this.change(path, 'Не удалось удалить', async () => {
                await this.refreshUsage()
                const block = await this.removalBlock(item)
                if (block) return this.refuse(block)
                await api.removePath(this.channel!, path, type === 'folder')
                useSchedule().forgetSource(path)
                this.forget(path)
                this.selection = null
                await this.load(parentPath(path))
                return true
            })
        },

        isUploadingTo(path: string) {
            return this.uploads.some((upload) => isInside(upload.folder, path))
        },

        /** Убирает из памяти папку, которой больше нет на прежнем месте. */
        forget(path: string) {
            for (const key of subtree(this.folders, path)) {
                delete this.folders[key]
                delete this.errors[key]
            }
            for (const key of Object.keys(this.sizes)) if (isInside(key, path)) delete this.sizes[key]
            this.saveSizes()
            forgetStrips(this.channel!, path)
            this.opened = this.opened.filter((item) => !isInside(item, path))
            if (this.selection && isInside(this.selection.path, path)) this.selection = null
        },
        /** Папку перенесли: раскрытое внутри неё остаётся раскрытым. */
        follow(from: string, to: string) {
            const opened = this.opened.map((item) => (isInside(item, from) ? to + item.slice(from.length) : item))

            // Размер от переноса не меняется, спрашивать его снова не нужно.
            for (const [path, size] of Object.entries(this.sizes)) {
                if (isInside(path, from)) this.sizes[to + path.slice(from.length)] = size
            }
            this.forget(from)
            this.opened = opened
        },

        /** Ставит файлы в очередь. Без `folder` — в выбранную папку. */
        async upload(files: Iterable<File>, folder?: string) {
            const ui = usePultUi()
            const own = session
            const target = folder ?? this.targetFolder
            const suitable = [...files].filter((file) => {
                const problem = uploadProblem(file, this.extensions) || nameProblem(file.name)
                if (problem) ui.say(`«${file.name}»: ${problem}`, true)
                return !problem
            })
            if (!suitable.length) return
            let content: FolderContent

            this.reveal(target)
            try {
                content = await this.fresh(target)
            } catch (error) {
                return ui.fail('Загрузка не началась', error)
            }
            if (own !== session) return
            for (const file of suitable) {
                const label = withoutExtension(file.name)
                const queued = this.uploads.some(
                    (item) =>
                        item.folder === target && withoutExtension(item.name).toLowerCase() === label.toLowerCase(),
                )

                if (queued || isTaken(content, file.name, false)) {
                    ui.say(`Там уже есть «${label}»`, true)
                    continue
                }
                const id = ++lastUpload
                waiting.set(id, file)
                this.uploads.push({ id, name: file.name, folder: target, progress: null })
            }
            void this.runUploads()
        },

        /** Файлы идут по одному, каждый и так грузится в четыре потока. */
        async runUploads() {
            if (active) return
            const next = waiting.entries().next().value
            if (!next) return
            const [id, file] = next
            const item = this.uploads.find((entry) => entry.id === id)

            waiting.delete(id)
            if (item) await this.uploadOne(item, file)
            void this.runUploads()
        },

        async uploadOne(item: UploadItem, file: File) {
            const ui = usePultUi()
            const own = session
            const { id, folder } = item
            const label = withoutExtension(file.name)
            const upload = api.uploadFile(this.channel!, folder, file)
            const timer = setInterval(() => (item.progress = upload.progress()), PROGRESS_MS)

            active = { id, upload }
            item.progress = 0
            try {
                await upload.done
                if (own !== session) return
                delete this.sizes[api.joinPath(folder, file.name)]
                forgetStrips(this.channel!, api.joinPath(folder, file.name))
                await this.load(folder)
                const seen = this.folders[folder]?.files.some((entry) => entry.fileName === file.name)

                if (seen || this.errors[folder]) ui.say(`«${label}» в медиа`)
                else ui.say(`«${label}» загружен, но сервер не смог его прочитать`, true)
            } catch (error) {
                // Остальные потоки этого файла иначе продолжили бы отправку.
                upload.cancel()
                if (!(error instanceof api.UploadCancelled)) ui.fail(`«${label}» не загружен`, error)
            } finally {
                clearInterval(timer)
                active = undefined
                this.uploads = this.uploads.filter((entry) => entry.id !== id)
            }
        },
        cancelUpload(id: number) {
            waiting.delete(id)
            if (active?.id === id) active.upload.cancel()
            this.uploads = this.uploads.filter((entry) => entry.id !== id)
        },
    },
})
