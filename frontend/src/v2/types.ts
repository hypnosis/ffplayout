import type { Output, PlayoutConfig } from '../types/playout_config'

/** Элемент плейлиста сервера. Незнакомые поля не разбираем, но возвращаем серверу как были. */
export interface ProgramItem {
    source: string
    in: number
    out: number
    duration: number
    title?: string | null
    ad?: boolean
    /** Своя заставка или бронь прямого эфира. Название — только подпись. */
    role?: 'filler' | 'live'
    [field: string]: unknown
}

export interface DayPlaylist {
    exists: boolean
    channel: string
    date: string
    program: ProgramItem[]
}

export type ClipKind = 'clip' | 'filler' | 'live'

/** Отрезок таймлайна. Все времена в секундах, `start` считается от начала эфирного дня. */
export interface Segment {
    kind: ClipKind
    name: string
    source: string
    start: number
    duration: number
    /** Заставка стоит только в этом промежутке. У общей `source` пустой. */
    own?: boolean
}

/** Своя заставка промежутка между роликами, от `start` до `end`. */
export interface GapFiller {
    start: number
    end: number
    source: string
    name: string
    /** Длина файла в секундах, у картинки 0. */
    loop: number
    /** Исходный элемент сервера, из него при записи берутся остальные поля. */
    raw: Partial<ProgramItem>
}

/** Клип черновика. `id` живёт только в браузере. */
export interface Clip extends Segment {
    id: string
    in: number
    out: number
    /** Исходный элемент сервера, из него при записи берутся остальные поля. */
    raw: ProgramItem
}

/** Что можно поставить в расписание: файл с сервера или прямой эфир, у него `source` пустой. */
export interface ClipSource {
    source: string
    name: string
    duration: number
    kind: 'clip' | 'live'
}

export interface MediaFile {
    /** Путь от корня хранилища, без начального слэша. */
    path: string
    /** Имя без расширения. */
    name: string
    fileName: string
    folder: string
    duration: number
}

export interface MediaFolder {
    path: string
    name: string
}

export interface FolderContent {
    folders: MediaFolder[]
    files: MediaFile[]
}

export type AudioLevel = { rms_db: number; peak_db: number }

export interface OnAirStatus {
    index: number
    playlist_date?: string
    ingest: boolean
    ingest_listener_name?: string | null
    mode: string
    /** Сколько секунд отыграл слот. После полуночи бывает отрицательным. */
    elapsed: number
    shift: number
    /** `is_placeholder` — вместо записи расписания сервер играет заставку. */
    media: ProgramItem & { is_placeholder?: boolean }
    volume?: number
    audio?: AudioLevel
}

export type BroadcastStatus = { running: false } | ({ running: true } & OnAirStatus)

/** Что сейчас в эфире, по данным сервера и расписанию. */
export interface OnAir extends Segment {
    elapsed: number
    /** Когда смена, неизвестно: идёт прямой эфир поверх расписания или впереди ничего нет. Тогда `duration` — 0. */
    remaining: number | null
}

/** Нагрузка сервера. Память и диск в байтах, процессор в процентах. */
export interface SystemStats {
    cpu: { cores: number; usage: number }
    memory: { total: number; used: number; process: number }
    storage?: { path: string; total: number; free: number }
}

/** Когда ушёл запрос, когда пришёл ответ и что сервер написал в заголовке Date. */
export interface ClockSample {
    dateMs: number
    sentAt: number
    receivedAt: number
}

export type OutputConfig = Output

export type ChannelConfig = PlayoutConfig

export interface OutputRow {
    id: number
    label: string
    active: boolean
    configured: boolean
    /** Вид выхода: stream, hls, desktop, moq, device. */
    name: string
    stream_url: string | null
    runtime_status?: string | null
    runtime_error?: string | null
    runtime_retryable?: boolean
}

export type OutputState = 'off' | 'ready' | 'connecting' | 'ok' | 'error'

export interface OutputItem {
    id: number
    label: string
    enabled: boolean
    state: OutputState
    error: string
    /** При ошибке: сервер продолжает попытки. */
    trying: boolean
}

export interface OutputForm {
    label: string
    /** Адрес сервера без ключа. */
    server: string
    key: string
}

export interface Permissions {
    media: { upload: boolean; delete: boolean; move: boolean; create_directory: boolean }
    playlists: { write: boolean; update: boolean; delete: boolean }
}
