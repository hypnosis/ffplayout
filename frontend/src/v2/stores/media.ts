import { defineStore } from 'pinia'

import { useConfig } from '@/stores/config'
import * as api from '../api'
import { dayName } from '../format'
import { OVERLAY_FOLDER } from '../layers'
import {
    baseName,
    type FolderListing,
    freeFolderName,
    isClip,
    isPicture,
    isTaken,
    listFiles,
    nameProblem,
    parentPath,
    picturesOf,
    serverFile,
    sizeOf,
    type Sizes,
    subtree,
    totalBytes,
    type UploadItem,
    uploadProblem,
    withoutExtension,
} from '../media'
import { displayName, isInside, relativeSource } from '../schedule'
import { TEXTS } from '../texts'
import type { ClipSource, MediaFile, Permissions } from '../types'
import { forgetFrames } from '../useFrame'
import { forgetStrips } from '../useStrip'
import { useBroadcast } from './broadcast'
import { type LayerUse, useLayers } from './layers'
import { useSchedule } from './schedule'
import { usePultUi } from './ui'

const PROGRESS_MS = 250
/** Сервер принимает не больше 16 запросов в секунду на всю страницу, обход папок не должен занять их все. */
const PAUSE_MS = 100
/** На папку уходит два запроса. */
const WALK_PAUSE_MS = 2 * PAUSE_MS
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
/** Как файл или папка названы на экране. */
export const labelOf = ({ type, path }: MediaSelection) =>
    type === 'folder' ? baseName(path) : withoutExtension(baseName(path))

export function toClipSource({ path, name, duration }: MediaFile): ClipSource {
    return { source: path, name, duration, kind: 'clip' }
}

export const useMedia = defineStore('pult-media', {
    state: () => ({
        channel: null as number | null,
        /** Загруженные папки по пути, корень — пустая строка. */
        folders: {} as Record<string, FolderListing>,
        errors: {} as Record<string, string>,
        /** Последний перенос или удаление, у удаления `to` — `null`. По нему списки правят раскрытые папки и выбор. */
        relocation: null as { from: string; to: string | null } | null,
        uploads: [] as UploadItem[],
        /** Путь, который сейчас переносится или удаляется. */
        busy: null as string | null,
        /** Логотип, который сейчас накладывается на эфир. Пустая строка — логотип выключен. */
        logo: '',
        sizes: {} as Sizes,
    }),

    getters: {
        /** Все ролики из загруженных папок, по имени. */
        allFiles: (state): MediaFile[] => listFiles(state.folders, isClip),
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
                active?.upload.stop()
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
                const names = await api.listFileNames(this.channel!, path)
                if (own !== session) return
                const { extensions } = this
                const shown = (file: MediaFile) =>
                    !isPicture(file) &&
                    (!extensions.length || extensions.some((item) => file.fileName.toLowerCase().endsWith(`.${item}`)))
                const folders = content.folders.filter((folder) => !isInside(folder.path, OVERLAY_FOLDER))
                const gone = (this.folders[path]?.folders ?? []).filter(
                    (old) => !folders.some((folder) => folder.path === old.path),
                )

                gone.forEach((folder) => this.forget(folder.path))
                this.folders[path] = {
                    folders,
                    files: content.files.filter(shown),
                    images: picturesOf(path, names),
                    names,
                }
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

        /** Обходит папку со всеми вложенными. */
        async walk(root: string) {
            const own = session
            const queue = [root]

            // Папки по одной: сервер ограничивает число запросов в секунду.
            for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
                await this.load(path)
                await pause(WALK_PAUSE_MS)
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

        /**
         * Выполняет одну правку хранилища за раз. `false` — не вышло. `stay` прерывает её, если с канала уже ушли: звать
         * после каждого ожидания, перед запросом и перед правкой соседних хранилищ.
         */
        async change<T>(
            path: string,
            failure: string,
            task: (channel: number, stay: () => void) => Promise<T | false>,
        ): Promise<T | false> {
            if (this.busy !== null) return false
            const own = session
            const stay = () => {
                if (own !== session) throw new Error('канал переключили')
            }

            this.busy = path
            try {
                return await task(this.channel!, stay)
            } catch (error) {
                // На другом канале сообщение о брошенной правке только сбило бы с толку.
                if (own === session) usePultUi().fail(failure, error)
                return false
            } finally {
                if (own === session) this.busy = null
            }
        },
        refuse(reason: string): false {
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

        /** Создаёт «Новую папку» и возвращает её путь. Имя пользователь меняет следующим шагом. */
        createFolder(parent: string) {
            return this.change(parent, 'Папка не создана', async (channel, stay) => {
                const path = api.joinPath(parent, freeFolderName(await this.fresh(parent)))

                stay()
                await api.createFolder(channel, path)
                stay()
                await this.load(parent)
                return path
            })
        },

        /** `name` — имя файла с расширением или имя папки. Возвращает новый путь. */
        async rename(item: MediaSelection, name: string) {
            const problem = nameProblem(name)

            if (problem) return this.refuse(problem)
            return this.relocate(item, api.joinPath(parentPath(item.path), name), 'Не удалось переименовать')
        },
        /** Переносит файл или папку внутрь `folder`. Возвращает новый путь. */
        moveTo(item: MediaSelection, folder: string) {
            return this.relocate(item, api.joinPath(folder, baseName(item.path)), 'Не удалось перенести')
        },

        relocate(item: MediaSelection, to: string, failure: string): Promise<string | false> {
            const { type, path: from } = item
            const parent = parentPath(to)

            if (from === to) return Promise.resolve(to)
            if (isInside(OVERLAY_FOLDER, from)) {
                const reason = `В «${baseName(from)}» лежат картинки слоёв, её нельзя переименовать или перенести`

                return Promise.resolve(this.refuse(reason))
            }
            return this.change(from, failure, async (channel, stay) => {
                const schedule = useSchedule()

                if (isInside(parent, from)) return this.refuse('Папку нельзя перенести в неё саму')
                // Совпавшую папку сервер молча использует как место назначения, поэтому проверяем сами.
                if (isTaken(await this.fresh(parent), baseName(to), type === 'folder', from)) {
                    return this.refuse(`Там уже есть «${labelOf({ type, path: to })}»`)
                }
                await this.refreshSchedule()
                stay()
                const scheduled = (await schedule.usesOf(from)).length > 0
                stay()
                if (scheduled && !schedule.canWrite) {
                    return this.refuse(`«${labelOf(item)}» стоит в расписании, а менять его нельзя: нет прав`)
                }
                // Файл в эфире, заставку и логотип сервер ищет по старому пути.
                await this.refreshUsage()
                stay()
                const uses = await useLayers().usesOf(from)
                stay()
                const block = this.blockNow(item) || this.layerBlock(item, uses)
                if (block) return this.refuse(block)

                await api.renamePath(channel, from, to)
                await this.updateLayers(channel, from, to, stay)
                if (this.channel === channel) {
                    this.follow(from, to)
                    await this.updateSchedule(channel, from, to)
                }
                if (this.channel !== channel && scheduled) {
                    usePultUi().say(
                        `«${labelOf(item)}» перенесён, но расписание прежнего канала могло не обновиться`,
                        true,
                    )
                }
                stay()
                await this.load(parentPath(from))
                if (parent !== parentPath(from)) await this.load(parent)
                if (type === 'folder') await this.walk(to)
                return to
            })
        },

        /** Меняет путь в элементах на слоях. Не вышло или ушли с канала — возвращает файл на место и бросает ошибку. */
        async updateLayers(channel: number, from: string, to: string, stay: () => void) {
            const layers = useLayers()

            try {
                stay()
                await layers.renamePicture(from, to)
            } catch (error) {
                try {
                    await api.renamePath(channel, to, from)
                } catch {
                    // Назад тоже не вышло: файл остаётся на новом месте, а правки элементов уйдут, когда сервер ответит.
                    return
                }
                stay()
                await layers.renamePicture(to, from).catch(() => undefined)
                throw error
            }
        },

        /** Меняет путь в расписании после переноса на сервере. */
        async updateSchedule(channel: number, from: string, to: string) {
            const schedule = useSchedule()
            const here = () => this.channel === channel

            try {
                await schedule.renameSource(from, to)
                // День изменили в другом окне: вместо правки загрузилась новая версия со старым путём.
                if (here() && (await schedule.usesOf(from)).length && here()) await schedule.renameSource(from, to)
            } catch (error) {
                if (here()) usePultUi().fail('Файл перенесён, но расписание не обновлено', error)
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
                return 'В папку загружается ролик.'
            }
            if (filler !== undefined) {
                return filler === fillerSource
                    ? `«${displayName(filler)}» сейчас заставка. Выберите другую.`
                    : `«${displayName(filler)}» остаётся заставкой до перезапуска эфира.`
            }
            if (this.logo && isInside(this.logo, path)) {
                return `«${baseName(this.logo)}» — логотип канала. Сначала смените или выключите его в настройках.`
            }
            if (current && isInside(current.source, path)) return `«${current.name}» сейчас в эфире.`
            return ''
        },
        /** Почему файл или папку нельзя удалить из-за эфира и расписания, пустая строка — можно. */
        async removalBlock(item: MediaSelection): Promise<string> {
            const block = this.blockNow(item)
            if (block) return block
            const schedule = useSchedule()
            const use = (await schedule.usesOf(item.path))[0]

            if (!use) return ''
            const place = this.placeText(use.date, use.clip.start)
            return `«${use.clip.name}» стоит в эфире: ${place}. Сначала уберите его с таймлайна.`
        },
        /** Почему нельзя трогать картинку, которая стоит на слоях: элементы сейчас не изменить. Пустая строка — можно. */
        layerBlock(item: MediaSelection, uses: LayerUse[]): string {
            if (!uses.length) return ''
            if (!useSchedule().canWrite) return `«${labelOf(item)}» стоит на слое, а менять его нельзя: нет прав`
            return useLayers().blockHint ? `«${labelOf(item)}» стоит на слое. ${TEXTS.noGraphics}` : ''
        },
        /** Что будет со слоями после удаления, пустая строка — ничего. */
        layerLoss({ type }: MediaSelection, uses: LayerUse[]): string {
            const [use] = uses
            if (!use) return ''
            const one = new Intl.PluralRules('ru').select(uses.length) === 'one'
            const place =
                uses.length > 1
                    ? `на слоях в ${uses.length} ${one ? 'месте' : 'местах'}`
                    : `на слое ${this.placeText(use.start.date, use.start.seconds)}`

            if (type === 'folder') return `Картинки из неё стоят ${place}. Там останется пустое место.`
            return `Она стоит ${place}. Там останется пустое место. Вернуть картинку будет нельзя.`
        },
        /** «завтра в 15:18». */
        placeText(date: string, seconds: number) {
            const day = dayName(date, useBroadcast().today ?? '').toLowerCase()

            return `${day} в ${useSchedule().timeText(seconds)}`
        },

        /** Удаляет насовсем. Вопрос «точно?» задаёт панель. */
        remove(item: MediaSelection) {
            const { type, path } = item

            return this.change(path, 'Не удалось удалить', async (channel, stay) => {
                await this.refreshUsage()
                stay()
                const layers = useLayers()
                const removal = await this.removalBlock(item)
                stay()
                const block = removal || this.layerBlock(item, await layers.usesOf(path))
                stay()
                if (block) return this.refuse(block)
                // Картинка уже погашена: дальше либо удаляем файл на своём канале, либо возвращаем показ.
                const restore = await layers.hidePicture(path)

                try {
                    await api.removePath(channel, path, type === 'folder')
                } catch (error) {
                    // Нужно и после ухода с канала: там остались бы заглушки.
                    restore()
                    throw error
                }
                stay()
                useSchedule().forgetSource(path)
                this.forget(path)
                await this.load(parentPath(path))
                return true
            })
        },

        isUploadingTo(path: string) {
            return this.uploads.some((upload) => isInside(upload.folder, path))
        },

        /** Файла или папки больше нет. */
        forget(path: string) {
            this.dropKnown(path)
            this.relocation = { from: path, to: null }
        },
        /** Файл или папку перенесли. */
        follow(from: string, to: string) {
            // Размер от переноса не меняется, спрашивать его снова не нужно.
            for (const [path, size] of Object.entries(this.sizes)) {
                if (isInside(path, from)) this.sizes[to + path.slice(from.length)] = size
            }
            this.dropKnown(from)
            this.relocation = { from, to }
        },
        /** Убирает из памяти всё, что известно о прежнем месте. */
        dropKnown(path: string) {
            for (const key of subtree(this.folders, path)) {
                delete this.folders[key]
                delete this.errors[key]
            }
            for (const key of Object.keys(this.sizes)) if (isInside(key, path)) delete this.sizes[key]
            this.saveSizes()
            this.dropPictures(path)
        },
        /** Миниатюры и ленты кадров прежнего файла. */
        dropPictures(path: string) {
            forgetFrames(this.channel!, path)
            forgetStrips(this.channel!, path)
        },

        /** Ставит файлы в очередь. */
        async upload(files: Iterable<File>, folder: string) {
            const ui = usePultUi()
            const own = session
            const suitable = [...files].map(serverFile).filter((file) => {
                const problem = uploadProblem(file, this.extensions) || nameProblem(file.name)
                if (problem) ui.say(`«${file.name}»: ${problem}`, true)
                return !problem
            })
            if (!suitable.length) return
            let content: FolderListing

            try {
                content = await this.fresh(folder)
            } catch (error) {
                return ui.fail('Загрузка не началась', error)
            }
            if (own !== session) return
            for (const file of suitable) {
                const label = withoutExtension(file.name)
                const queued = this.uploads.some(
                    (item) =>
                        item.folder === folder && withoutExtension(item.name).toLowerCase() === label.toLowerCase(),
                )

                if (queued || isTaken(content, file.name, false)) {
                    ui.say(`Там уже есть «${label}»`, true)
                    continue
                }
                const id = ++lastUpload
                waiting.set(id, file)
                this.uploads.push({ id, name: file.name, folder, progress: null })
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
                this.dropPictures(api.joinPath(folder, file.name))
                await this.load(folder)
                const { files = [], images = [] } = this.folders[folder] ?? {}
                const seen = [...files, ...images].some((entry) => entry.fileName === file.name)

                if (seen || this.errors[folder]) ui.say(`«${label}» в медиа`)
                else ui.say(`«${label}» загружен, но сервер не смог его прочитать`, true)
            } catch (error) {
                // Остальные потоки этого файла иначе продолжили бы отправку.
                upload.stop()
                if (!(error instanceof api.UploadCancelled)) ui.fail(`«${label}» не загружен`, error)
            } finally {
                clearInterval(timer)
                active = undefined
                this.uploads = this.uploads.filter((entry) => entry.id !== id)
            }
        },
        async cancelUpload(id: number) {
            const own = session
            const item = this.uploads.find((entry) => entry.id === id)
            const cancelling = active?.id === id ? active.upload.cancel() : undefined

            waiting.delete(id)
            this.uploads = this.uploads.filter((entry) => entry.id !== id)
            if (!item || !cancelling) return
            await cancelling
            // Отмена могла опоздать: последний кусок уже дошёл, и файл готов.
            if (own === session) await this.load(item.folder)
        },
    },
})
