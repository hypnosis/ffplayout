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

/** Первый выход сервер включает сам, даже если его выключили. Поэтому первым ставим включённый, а без него — превью. */
function enabledFirst(outputs: OutputConfig[]): OutputConfig[] {
    const first = outputs.find((output) => output.enabled) ?? outputs.find((output) => output.mode === 'hls')
    if (first) return [{ ...first, enabled: true }, ...outputs.filter((output) => output !== first)]

    const sample = outputs[0]!
    return [{ ...createPreview(sample), ...sharedEncoding(sample) }, ...outputs]
}

function withOutputs(config: ChannelConfig, outputs: OutputConfig[]): ChannelConfig {
    const list = enabledFirst(outputs).map((output) => ({
        ...output,
        share_encoding: output.encoding_source_id !== null,
    }))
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

/** Сервер пробует три минуты и только потом признаёт подключение сломанным. */
const SERVER_TRIES_MS = 180_000
/** Пауза после неудачной записи. */
const SWITCH_OFF_RETRY_MS = 30_000

/**
 * Попытки подключиться закончились неудачей. Без `runtime_retryable` это сбой самого эфира: его сервер
 * отмечает сразу у всех выходов, и выключать их нельзя.
 */
export function gaveUp(row: OutputRow) {
    return (
        row.configured &&
        row.active &&
        row.name === 'stream' &&
        row.runtime_status === 'failed' &&
        row.runtime_retryable === true
    )
}

/** Остальные подключения тоже не работают: похоже на обрыв интернета у сервера, он пройдёт сам. */
export function othersDown(rows: readonly OutputRow[], id: number) {
    const others = rows.filter((row) => row.configured && row.active && row.name === 'stream' && row.id !== id)

    return others.length > 0 && !others.some((row) => row.runtime_status === 'running')
}

/** Подключение включили или сменили ему адрес: прежние неудачи к нему больше не относятся. */
function startedOver(before: OutputRow | undefined, after: OutputRow) {
    return !before || before.stream_url !== after.stream_url || (after.active && !before.active)
}

/** До какого времени не выключать подключения. Номер выхода → время в миллисекундах. */
export type Holds = Record<number, number>

export function holdStartedOver(holds: Holds, before: readonly OutputRow[], after: readonly OutputRow[], now: number) {
    const fresh = after.filter((row) =>
        startedOver(
            before.find(({ id }) => id === row.id),
            row,
        ),
    )

    return { ...holds, ...Object.fromEntries(fresh.map(({ id }) => [id, now + SERVER_TRIES_MS])) }
}

export function holdAfterAttempt(holds: Holds, id: number, now: number): Holds {
    return { ...holds, [id]: now + SWITCH_OFF_RETRY_MS }
}

export function brokenOutputs(rows: readonly OutputRow[], holds: Holds, now: number) {
    return rows.filter((row) => gaveUp(row) && !othersDown(rows, row.id) && now >= (holds[row.id] ?? 0))
}

/** Выключает сломанное подключение. Если его успели удалить, выключить или исправить — бросает ошибку. */
export function switchOffBroken(config: ChannelConfig, row: OutputRow): ChannelConfig {
    const output = allOutputs(config).find(({ id }) => id === row.id)

    if (!output?.enabled || output.mode !== 'stream' || output.stream_url !== row.stream_url) {
        throw new Error('Подключение уже изменили')
    }
    return editOutput(config, row.id, { enabled: false })
}

/** Почему подключения выключились сами. Номер выхода → причина. */
export type OffReasons = Record<string, string>

/** Причина живёт, пока подключение не включили, не исправили и не удалили. `before` — `null` при первой загрузке. */
export function keepReasons(reasons: OffReasons, before: readonly OutputRow[] | null, after: readonly OutputRow[]) {
    return Object.fromEntries(
        Object.entries(reasons).filter(([id]) => {
            const row = after.find((item) => item.id === Number(id))
            if (!row?.configured) return false
            return before
                ? !startedOver(
                      before.find((item) => item.id === row.id),
                      row,
                  )
                : !row.active
        }),
    )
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
