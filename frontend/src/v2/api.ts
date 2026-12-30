import { authFetch, AuthFetchError, type AuthFetchOptions, authFetchRaw } from '@/composables/authFetch'
import { createFilePreviewUrl } from '@/composables/fileAccess'
import { randomId } from '@/composables/randomId'
import { batchKey, discardBatch, findBatch, forgetBatch, whenDiscarded } from '@/composables/uploadBatches'
import { UploadError } from '@/composables/uploadRetry'
import { useFileUpload } from '@/composables/useFileUpload'
import { useConfig } from '@/stores/config'
import type { LayersStatus } from './layers'
import type { LayerCommand } from './layerSync'
import { toConfigPath, toServerPath } from './paths'
import type { StripInfo } from './strip'
import type {
    BroadcastStatus,
    ChannelConfig,
    ClockSample,
    DayPlaylist,
    FolderContent,
    OnAirStatus,
    OutputRow,
    ProgramItem,
    SystemStats,
} from './types'

/** Единственное место, где пульт обращается к серверу. Сменится ядро эфира — меняется только этот файл. */

const JSON_HEADERS = { 'Content-Type': 'application/json' }
/** Паузы перед повторами, когда сервер просит подождать. Его лимит считается за секунду. */
const RETRY_DELAYS_MS = [300, 800, 1600]
/** Дольше ключ потока не ждём: пока запрос висит, переподключаться некому. */
const STREAM_KEY_MS = 10_000

/** Повторяет запрос на 429: так отвечает только ограничитель, до выполнения команды дело ещё не дошло. */
async function patiently<T>(task: () => Promise<T>): Promise<T> {
    for (const delay of RETRY_DELAYS_MS) {
        try {
            return await task()
        } catch (error) {
            if (!isStatus(error, 429)) throw error
        }
        // Разброс, чтобы запросы, отклонённые вместе, не пришли вместе снова.
        await new Promise((resolve) => setTimeout(resolve, delay * (1 + Math.random() / 2)))
    }
    return task()
}

function request<T>(url: string, options?: AuthFetchOptions) {
    return patiently(() => authFetch<T>(url, options))
}

function send<T>(method: 'POST' | 'PUT', url: string, body: unknown) {
    return request<T>(url, { method, headers: JSON_HEADERS, body: JSON.stringify(body) })
}

export function isStatus(error: unknown, status: number) {
    return (error instanceof AuthFetchError || error instanceof UploadError) && error.status === status
}

/** До сервера не достучались. fetch без ответа бросает TypeError, на 502–504 отвечает прокси. */
export function isUnreachable(error: unknown) {
    return error instanceof TypeError || [502, 503, 504].some((status) => isStatus(error, status))
}

/** Текст ошибки для пользователя. */
export function errorText(error: unknown) {
    if (isStatus(error, 401)) return 'Нужно войти заново'
    if (isStatus(error, 403)) return 'Недостаточно прав'
    if (isStatus(error, 429)) return 'Слишком много запросов, подождите минуту'
    if (isStatus(error, 507)) return 'Мало места на диске'
    // fetch без ответа сервера бросает TypeError. На 502–504 отвечает прокси, и вместо текста там страница HTML.
    if (error instanceof TypeError) return 'Сервер не отвечает'
    if (error instanceof UploadError && [502, 503, 504].includes(error.status)) return 'Сервер не отвечает'
    return error instanceof Error && error.message ? error.message : 'Неизвестная ошибка'
}

// Эфир

type StatusPayload = Partial<OnAirStatus> & { running?: boolean }

function parseStatus(payload: StatusPayload): BroadcastStatus {
    // Когда эфир идёт, поля `running` в ответе нет.
    if (payload.running === false || !payload.media) return { running: false }
    return { ...(payload as OnAirStatus), running: true }
}

export interface StatusStream {
    onStatus: (status: BroadcastStatus) => void
    onError: () => void
}

/** Состояние эфира четыре раза в секунду. Возвращает функцию, которая закрывает поток. */
export async function openStatusStream(channel: number, { onStatus, onError }: StatusStream) {
    // Ключ потока живёт полчаса, поэтому на каждое подключение берём новый.
    const { uuid } = await request<{ uuid: string }>('/api/generate-uuid', {
        method: 'POST',
        signal: AbortSignal.timeout(STREAM_KEY_MS),
    })
    const query = new URLSearchParams({ endpoint: 'playout', uuid })
    const source = new EventSource(`/data/event/${channel}?${query}`)

    source.onmessage = ({ data }: MessageEvent<string>) => {
        // Первым приходит слово «connected», а не JSON.
        if (data.startsWith('{')) onStatus(parseStatus(JSON.parse(data)))
    }
    source.onerror = () => {
        source.close()
        onError()
    }
    return () => source.close()
}

/** 409 — эфир уже запускается или останавливается. */
export function setProcess(channel: number, command: 'start' | 'stop' | 'restart') {
    return send<string>('POST', `/api/control/${channel}/process`, { command })
}

export interface NavigationResult {
    operation?: string
    /** `live_ingest_active` — идёт прямой эфир, `no_playable_clip` — переходить некуда. */
    reason?: string
    shifted_seconds?: number
}

export function navigate(channel: number, control: 'reset' | 'next' | 'back') {
    return send<NavigationResult>('POST', `/api/control/${channel}/playout`, { control })
}

/** Громкость эфира от 0 до 1.5, меняется на ходу. */
export function setVolume(channel: number, volume: number) {
    return send<string>('PUT', `/api/control/${channel}/audio`, { volume })
}

// Сервер

/** Нагрузка и заодно время сервера: точнее, чем дата в заголовке, сервер его не сообщает. */
export function getSystem(channel: number) {
    return patiently(() => measureSystem(channel))
}

async function measureSystem(channel: number): Promise<{ stats: SystemStats; clock: ClockSample | null }> {
    const url = `/api/system/${channel}`
    const sentAt = Date.now()
    const response = await authFetchRaw(url)
    const receivedAt = Date.now()
    const dateMs = Date.parse(response.headers.get('Date') ?? '')

    if (!response.ok) throw new AuthFetchError(response, await response.text())
    return {
        stats: (await response.json()) as SystemStats,
        clock: Number.isNaN(dateMs) ? null : { dateMs, sentAt, receivedAt },
    }
}

// Расписание

export async function getPlaylist(channel: number, date: string): Promise<DayPlaylist> {
    // Плейлиста на день нет — сервер отвечает 204 без тела.
    const day = await request<Partial<DayPlaylist> | undefined>(`/api/playlist/${channel}?date=${date}`)

    return {
        exists: day !== undefined && day.exists !== false,
        channel: day?.channel ?? '',
        date,
        program: day?.program ?? [],
    }
}

/** Пустой список тоже сохраняется: иначе эфир доиграет старый. Содержимое без изменений сервер отклоняет с 409. */
export function savePlaylist(channel: number, date: string, channelName: string, program: ProgramItem[]) {
    return send<string>('POST', `/api/playlist/${channel}`, { channel: channelName, date, program })
}

// Слои

export function getLayers(channel: number) {
    return request<LayersStatus>(`/api/graphics/${channel}`)
}

/** `revision` — версия слоёв, которую мы видели. 409 — она устарела или сервер отказал, это видно по свежей версии. */
export function layerCommand(channel: number, revision: number, command: LayerCommand) {
    return send<{ revision: number }>('POST', `/api/graphics/${channel}`, { revision, ...command })
}

// Медиа. Все пути считаются от корня хранилища, корень — пустая строка.

type BrowseResponse = {
    folders?: string[]
    files?: { name: string; duration: number }[]
}

function storageOf(channel: number) {
    const storage = useConfig().channels.find(({ id }) => id === channel)?.storage

    // Без корня сервер мог бы понять путь по-своему и тронуть другой файл.
    if (!storage) throw new Error('не загружены настройки канала')
    return storage
}

/** Все пути к файлам уходят на сервер только через эту функцию. */
const filePath = (channel: number, path: string) => toServerPath(path, storageOf(channel))

export function joinPath(folder: string, name: string) {
    return folder ? `${folder}/${name}` : name
}

/** Сервер измеряет длину каждого файла, поэтому большая папка отвечает не сразу. */
export async function browse(channel: number, folder: string): Promise<FolderContent> {
    const body = { source: filePath(channel, folder), folders_only: false }
    const { folders = [], files = [] } = await send<BrowseResponse>('POST', `/api/file/${channel}/browse`, body)

    return {
        folders: folders.map((name) => ({ name, path: joinPath(folder, name) })),
        files: files.map(({ name, duration }) => ({
            path: joinPath(folder, name),
            name: name.replace(/(.)\.[^.]+$/, '$1'),
            fileName: name,
            folder,
            duration,
        })),
    }
}

/** Все файлы папки с размерами, в том числе картинки: в `browse` попадают только ролики. */
export async function listEntries(channel: number, folder: string): Promise<{ name: string; size: number }[]> {
    const body = { source: filePath(channel, folder), initial: false }
    const url = `/api/file/${channel}/browse-selection`
    const { files } = await send<{ files: { name: string; size: number }[] }>('POST', url, body)

    return files
}

export async function listFileNames(channel: number, folder: string): Promise<string[]> {
    return (await listEntries(channel, folder)).map(({ name }) => name)
}

export async function createFolder(channel: number, path: string) {
    return send<unknown>('POST', `/api/file/${channel}/create-folder`, { source: filePath(channel, path) })
}

/** Переименование и перенос — одна операция. Если `target` уже есть и это папка, файл уйдёт внутрь неё. */
export async function renamePath(channel: number, source: string, target: string) {
    return send<unknown>('POST', `/api/file/${channel}/rename`, {
        source: filePath(channel, source),
        target: filePath(channel, target),
    })
}

/** Удаляет насовсем, корзины на сервере нет. */
export async function removePath(channel: number, path: string, recursive = false) {
    return send<unknown>('POST', `/api/file/${channel}/remove`, { source: filePath(channel, path), recursive })
}

/** Временная ссылка на файл для просмотра в браузере. */
export async function getPreviewUrl(channel: number, path: string) {
    const source = filePath(channel, path)

    return patiently(() => createFilePreviewUrl(channel, source))
}

/** Путь файла для адреса запроса. */
function urlPath(channel: number, path: string) {
    return filePath(channel, path).replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/')
}

/** `pending` — лента ещё собирается или ждёт очереди, `failed` — собрать её не вышло. */
export type StripAnswer = ({ state: 'ready' } & StripInfo) | { state: 'pending' | 'failed' }

/** Описание ленты кадров. Первый запрос заодно просит сервер её собрать. */
export function getStrip(channel: number, path: string) {
    return request<StripAnswer>(`/api/file/${channel}/strip/${urlPath(channel, path)}`)
}

export function getStripPicture(channel: number, path: string, version: string) {
    const url = `/api/file/${channel}/strip-picture/${urlPath(channel, path)}?version=${encodeURIComponent(version)}`

    return request<Blob>(url, { responseType: 'blob' })
}

/** Размер файла в байтах. Само содержимое не скачивается. */
export function getFileSize(channel: number, path: string) {
    const url = `/file/${channel}/${urlPath(channel, path)}`

    return patiently(async () => {
        const response = await authFetchRaw(url, { method: 'HEAD' })
        if (!response.ok) throw new AuthFetchError(response, '')
        const size = Number(response.headers.get('Content-Length') ?? NaN)

        if (!Number.isFinite(size)) throw new Error('сервер не сообщил размер файла')
        return size
    })
}

export interface Upload {
    /** Доля от 0 до 1. */
    progress: () => number
    done: Promise<void>
    /** Останавливает отправку. Принятое остаётся на сервере, тот же файл потом догрузится. */
    stop: () => void
    /** Отмена человеком: останавливает отправку и удаляет принятое с сервера. Ждёт его ответа, но недолго. */
    cancel: () => Promise<void>
}

/** Так сервер отвечает на куски отменённой загрузки. */
const UPLOAD_CANCELLED = 'Upload was cancelled'

export class UploadCancelled extends Error {}

export function uploadFile(channel: number, folder: string, file: File): Upload {
    const { uploadFile: start, currentProgress } = useFileUpload()
    const url = `/api/file/${channel}/upload?path=${encodeURIComponent(filePath(channel, folder))}`
    const target = `${url}\0${file.name}`
    const key = batchKey(url, file)
    let batchId: string | undefined
    let over = false
    const abort = new AbortController()
    const send = () => {
        batchId = findBatch(key) ?? randomId()
        return start(file, { url, method: 'PUT', batchId, signal: abort.signal })
    }
    const upload = async () => {
        // Прежнюю загрузку с этим именем отменили: пока сервер её не удалил, имя занято.
        await whenDiscarded(target)
        abort.signal.throwIfAborted()
        try {
            await send()
        } catch (error) {
            // Отмена дошла до сервера, а его ответ — нет. Этот номер он больше не примет.
            if (abort.signal.aborted || !isStatus(error, 409) || errorText(error) !== UPLOAD_CANCELLED) throw error
            forgetBatch(key)
            await send()
        }
    }
    const done = upload().then(
        () => void (over = true),
        (error) => {
            throw abort.signal.aborted ? new UploadCancelled('Загрузка отменена') : error
        },
    )
    const stop = () => {
        over = true
        abort.abort()
    }
    const cancel = async () => {
        if (over) return
        stop()
        if (!batchId) return
        const query = new URLSearchParams({ file_name: file.name, size: String(file.size), batch_id: batchId })
        const remove = async () => {
            try {
                await request(`${url}&${query}`, { method: 'DELETE' })
                return true
            } catch (error) {
                // Старый сервер удалять загрузки не умеет.
                if (isStatus(error, 404) || isStatus(error, 405)) return false
                throw error
            }
        }

        await discardBatch({ target, uploadKey: key, batchId, remove })
    }

    return { progress: () => currentProgress.value / 100, done, stop, cancel }
}

// Подключения и настройки канала

/** Подключиться сейчас. 409 — повторять уже нечего. */
export function retryOutput(channel: number, id: number) {
    return request<boolean>(`/api/playout/outputs/${channel}/${id}/retry`, { method: 'POST' })
}

export function getOutputs(channel: number) {
    return request<OutputRow[]>(`/api/playout/outputs/${channel}`)
}

export function getConfig(channel: number) {
    return request<ChannelConfig>(`/api/playout/config/${channel}`)
}

let configQueue: Promise<unknown> = Promise.resolve()

/**
 * Читает настройки канала, меняет и записывает целиком: по частям сервер их не принимает. Правки идут по одной,
 * чтобы две панели не затёрли друг друга.
 * `requires_restart: true` — сохранено, но эфир подхватит настройку только после перезапуска.
 */
export function changeConfig(channel: number, change: (config: ChannelConfig) => ChannelConfig) {
    const result = configQueue.then(async () => {
        const config = change(await getConfig(channel))
        const root = storageOf(channel)

        return send<{ requires_restart: boolean }>('PUT', `/api/playout/config/${channel}`, {
            ...config,
            storage: { ...config.storage, filler: toConfigPath(config.storage.filler, root) },
            processing: { ...config.processing, logo: toConfigPath(config.processing.logo, root) },
        })
    })
    configQueue = result.catch(() => undefined)
    return result
}
