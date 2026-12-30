import { recordingForOutputs } from '../composables/outputEncoding.ts'
import type { ChannelConfig, OutputConfig, OutputForm, OutputItem, OutputRow, OutputState } from './types.ts'

/** Сервер держит не больше восьми выходов, один из них занят превью. */
export const MAX_CONNECTIONS = 7
const MAX_OUTPUTS = 8
export const LIMIT_TEXT = `Больше ${MAX_CONNECTIONS} подключений добавить нельзя`

/** Все выходы канала одним списком: сервер хранит первый отдельно. */
export function allOutputs(config: ChannelConfig): OutputConfig[] {
    return [config.output, ...config.outputs]
}

/** Откуда новый выход берёт готовую картинку. Захват экрана и карты вывода сами её не кодируют. */
function sharedEncoding(sample: OutputConfig): Pick<OutputConfig, 'encoding_source_id' | 'encoding_variant'> {
    if (sample.encoding_source_id !== null) {
        return { encoding_source_id: sample.encoding_source_id, encoding_variant: sample.encoding_variant }
    }
    if (sample.mode === 'hls') return { encoding_source_id: sample.id, encoding_variant: sample.hls_playlist_name }
    return { encoding_source_id: sample.mode === 'stream' ? sample.id : null, encoding_variant: '' }
}

/** Настройки, которые имеют смысл только для своего вида выхода: от образца другого вида их не берём. */
const NEUTRAL = {
    id: 0,
    stream_format: '',
    hls_playlist_name: 'stream',
    hls_variants: [],
    protocol_options: {},
    muxer_options: {},
    metadata_options: {},
} satisfies Partial<OutputConfig>

function createPreview(sample: OutputConfig): OutputConfig {
    return {
        ...sample,
        ...NEUTRAL,
        mode: 'hls',
        label: 'preview-hls',
        enabled: true,
        stream_url: '',
        hls_segment_duration: 2,
        hls_list_size: 6,
    }
}

/** Первым нужен хоть какой-то выход: без него настройки не записать. Выключенный первый сервер переставляет сам. */
function withOutputs(config: ChannelConfig, outputs: OutputConfig[]): ChannelConfig {
    const list = outputs.map((output) => ({ ...output, share_encoding: output.encoding_source_id !== null }))
    const [output, ...rest] = list

    return { ...config, output: output!, outputs: rest, recording: recordingForOutputs(config.recording, list) }
}

export function splitUrl(url: string): Pick<OutputForm, 'server' | 'key'> {
    const slash = url.lastIndexOf('/')

    // Второй слэш из «rtmp://» ключ не отделяет.
    if (slash <= url.indexOf('://') + 2) return { server: url, key: '' }
    return { server: url.slice(0, slash), key: url.slice(slash + 1) }
}

export function joinUrl({ server, key }: Pick<OutputForm, 'server' | 'key'>) {
    const base = server.trim()
    const secret = key.trim()

    return secret ? `${base.replace(/\/+$/, '')}/${secret}` : base
}

export function isStreamServer(server: string) {
    return /^rtmps?:\/\/[^/\s]+/i.test(server.trim())
}

/** Адрес, скопированный вместе с ключом: `rtmp://сервер/приложение/ключ`. Для адреса без ключа — `null`. */
export function splitFullAddress(text: string): Pick<OutputForm, 'server' | 'key'> | null {
    const url = text.trim()

    return /^rtmps?:\/\/[^/\s]+\/[^/\s]+\/\S*[^/\s]$/i.test(url) ? splitUrl(url) : null
}

export type FormProblems = Partial<Record<keyof OutputForm, string>>

/** Что не так в окне подключения. `taken` — адреса остальных подключений вместе с ключами. */
export function formProblems(form: OutputForm, taken: string[]): FormProblems {
    const problems: FormProblems = {}

    if (!form.label.trim()) problems.label = 'Введите название'
    if (!isStreamServer(form.server)) problems.server = 'Адрес начинается с rtmp:// или rtmps://'
    if (!form.key.trim()) problems.key = 'Введите ключ трансляции'
    else if (/\s/.test(form.key.trim())) problems.key = 'В ключе не должно быть пробелов'
    // Второй поток с тем же ключом сервер трансляции отклонит или оборвёт первый.
    else if (taken.includes(joinUrl(form))) problems.key = 'Подключение с таким адресом и ключом уже есть'
    return problems
}

/** Кодирует тот выход, у которого нет чужого источника. Без других подключений картинку даёт превью. */
export function addOutput(config: ChannelConfig, form: OutputForm, enabled = true): ChannelConfig {
    const outputs = allOutputs(config)
    const own = { label: form.label.trim(), enabled, stream_url: joinUrl(form), stream_type: 'rtmp' as const }
    if (outputs.length >= MAX_OUTPUTS) throw new Error(LIMIT_TEXT)

    const streams = outputs.filter((output) => output.mode === 'stream')
    const sample =
        streams.find((output) => output.encoding_source_id === null) ??
        streams[0] ??
        outputs.find((output) => output.mode === 'hls') ??
        config.output
    const created: OutputConfig = {
        ...sample,
        ...(sample.mode === 'stream' ? {} : NEUTRAL),
        mode: 'stream',
        ...own,
        ...sharedEncoding(sample),
        id: 0,
    }
    return withOutputs(config, [...outputs, created])
}

export function editOutput(config: ChannelConfig, id: number, patch: Partial<OutputConfig>): ChannelConfig {
    return withOutputs(
        config,
        allOutputs(config).map((output) => (output.id === id ? { ...output, ...patch } : output)),
    )
}

/** Если удаляемый выход кодировал картинку для других, её начинает кодировать первый из них. */
export function removeOutput(config: ChannelConfig, id: number): ChannelConfig {
    const outputs = allOutputs(config)
    const removed = outputs.find((output) => output.id === id)
    const rest = outputs.filter((output) => output.id !== id)
    const followers = rest.filter((output) => output.encoding_source_id === id)
    const heir = followers.find((output) => output.mode === 'stream') ?? followers[0]
    if (removed && !rest.length) {
        return withOutputs(config, [{ ...createPreview(removed), encoding_source_id: null, encoding_variant: '' }])
    }
    if (!removed || !heir) return withOutputs(config, rest)

    return withOutputs(
        config,
        rest.map((output) => {
            if (output.encoding_source_id !== id) return output
            if (output.id !== heir.id) return { ...output, ...sharedEncoding({ ...heir, encoding_source_id: null }) }
            return {
                ...output,
                encoding_source_id: null,
                encoding_variant: '',
                // Свои варианты качества превью не выпускало, пока брало чужую картинку.
                hls_variants: [],
                inherit_resolution: removed.inherit_resolution,
                width: removed.width,
                height: removed.height,
                video_codec: removed.video_codec,
                video_options: removed.video_options,
                audio_codec: removed.audio_codec,
                audio_options: removed.audio_options,
                audio_bitrate: removed.audio_bitrate,
            }
        }),
    )
}

function outputState(row: OutputRow, running: boolean): OutputState {
    // Выключенное подключение ещё в эфире, пока сервер его не остановил.
    if (!row.active) return running && row.runtime_status === 'running' ? 'connecting' : 'off'
    if (!running) return 'ready'
    if (row.runtime_status === 'running') return 'ok'
    // «starting» с ошибкой — это новая попытка после обрыва, соединения ещё нет.
    if (row.runtime_status === 'failed' || row.runtime_status === 'retrying' || row.runtime_error) return 'error'
    return 'connecting'
}

const FAILURES: [RegExp, string][] = [
    [/resolve|name or service|unknown host|nodename/i, 'Адрес не найден'],
    // Для ненайденного имени сервер эфира тоже пишет «Input/output error».
    [/input\/output error|refused|unreachable|no route|timed? ?out/i, 'Сервер не отвечает'],
    [/denied|forbidden|unauthori[sz]ed|authentication|badname|not permitted|\b40[13]\b/i, 'Ключ не принят'],
    [/broken pipe|reset by peer|end of file|\beof\b/i, 'Сервер закрыл соединение'],
]

const VK_SERVER = /^rtmps?:\/\/([^/]*\.)?(vk\.(com|ru)|vkvideo\.ru|vkuserlive\.\w+|ovsu\.(mycdn\.me|okcdn\.ru))[:/]/i

/** Что случилось, простыми словами. Сам текст сервера не показываем: он английский и может содержать ключ. */
export function failureText(error: string, url: string) {
    if (/failed to publish/i.test(error)) {
        return `${VK_SERVER.test(url) ? 'ВК' : 'Сервер'} не принимает поток: трансляция завершена или ключ занят`
    }
    return FAILURES.find(([pattern]) => pattern.test(error))?.[1] ?? 'Проверьте адрес и ключ'
}

/** Первые попытки не удались. Сервер пробует дальше сам, но реже, и его можно поторопить. */
export function gaveUp(row: OutputRow) {
    return row.runtime_status === 'failed' && row.runtime_retryable === true
}

/** Подключения для экрана: без заготовок сервера и без служебного выхода для превью. */
export function outputItems(rows: readonly OutputRow[], running: boolean): OutputItem[] {
    return (
        rows
            .filter((row) => row.configured && row.name === 'stream')
            // Сервер ставит основной выход первым, и после переключения строки менялись бы местами.
            .sort((a, b) => a.id - b.id)
            .map((row) => ({
                id: row.id,
                label: row.label || 'Без названия',
                enabled: row.active,
                state: outputState(row, running),
                error: row.runtime_error ?? '',
                trying: row.runtime_status !== 'failed' || row.runtime_retryable === true,
            }))
    )
}
