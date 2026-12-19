import { AuthFetchError, authFetch, authFetchRaw } from '@/composables/authFetch'
import { createFilePreviewUrl } from '@/composables/fileAccess'
import {
    addDays,
    broadcastDate,
    findPastRecordings,
    foldersOverlap,
    upcomingDate,
    type DayPlaylist,
    type PastRecording,
} from '@/composables/pastRecordings'
import { useConfig } from '@/stores/config'
import { usePlaylist } from '@/stores/playlist'

const DAYS_BACK = 60
const DAYS_AHEAD = 90
const PARALLEL_REQUESTS = 8
const SCAN_TIMEOUT_MS = 15_000
/** Storage folders with permanent files: logos and the clip that fills gaps. */
const KEPT_FOLDERS = ['00-assets', 'filler']

export interface PastRecordingFile extends PastRecording {
    size: number
}

export interface RemovalResult {
    removed: PastRecordingFile[]
    /** Not deleted: scheduled in the meantime (`date`) or refused by the server (`error`). */
    kept: { file: PastRecordingFile; date?: string; error?: string }[]
}

async function mapParallel<T, R>(items: T[], task: (item: T) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length)
    let next = 0

    async function worker() {
        while (next < items.length) {
            const index = next++
            results[index] = await task(items[index] as T)
        }
    }

    await Promise.all(Array.from({ length: PARALLEL_REQUESTS }, worker))
    return results
}

export function usePastRecordings() {
    const configStore = useConfig()
    const playlistStore = usePlaylist()

    function channelContext() {
        const channel = configStore.channels[configStore.i]
        const config = configStore.playoutSaved

        // Folder mode and endless playlists can replay any file, and an overlapping
        // storage holds files of other channels: "past" is unknown there.
        if (
            !channel?.storage ||
            configStore.playoutConfigChannel !== channel.id ||
            !configStore.permissions?.media.delete ||
            config.processing.mode !== 'playlist' ||
            config.playlist.infinit ||
            configStore.channels.some(
                (other) => other.id !== channel.id && foldersOverlap(other.storage, channel.storage),
            )
        ) {
            return undefined
        }

        return {
            id: channel.id,
            root: channel.storage.replace(/[\\/]+$/, ''),
            today: broadcastDate(new Date(), channel.timezone ?? configStore.timezone, config.playlist.startInSec ?? 0),
            keep: [config.storage.filler, config.processing.logo, config.processing.vtt_dummy ?? '', ...KEPT_FOLDERS],
        }
    }

    /** Loads existing day playlists. Any failure rejects, so nothing is judged on partial data. */
    async function loadDays(channel: number, dates: string[], signal: AbortSignal): Promise<DayPlaylist[]> {
        const days = await mapParallel(dates, async (date) => {
            const data = await authFetch<Playlist | undefined>(`/api/playlist/${channel}?date=${date}`, { signal })
            if (data === undefined) return undefined
            if (!Array.isArray(data?.program)) throw new Error(`Invalid playlist ${date}`)
            return { date, program: data.program }
        })
        return days.filter((day) => day !== undefined)
    }

    async function loadUpcoming(channel: number, today: string, signal: AbortSignal): Promise<DayPlaylist[]> {
        const dates = Array.from({ length: DAYS_AHEAD + 1 }, (_, index) => addDays(today, index))
        const days = await loadDays(channel, dates, signal)
        if (playlistStore.hasUnsavedChanges && playlistStore.last_channel === channel) {
            days.push({ date: playlistStore.listDate, program: playlistStore.playlist })
        }
        return days
    }

    /** Size in bytes, or undefined if the file is already gone. */
    async function fileSize(channel: number, path: string, signal: AbortSignal): Promise<number | undefined> {
        try {
            const url = await createFilePreviewUrl(channel, path, signal)
            const response = await authFetchRaw(url, { headers: { Range: 'bytes=0-0' }, signal })
            const total = Number(response.headers.get('content-range')?.split('/')[1])
            await response.body?.cancel()
            if (!Number.isFinite(total)) throw new Error(`Unknown size of ${path}`)
            return total
        } catch (error) {
            if (error instanceof AuthFetchError && error.status === 404) return undefined
            throw error
        }
    }

    async function scan(): Promise<PastRecordingFile[]> {
        const context = channelContext()
        if (!context) return []

        const { id, root, today, keep } = context
        const signal = AbortSignal.timeout(SCAN_TIMEOUT_MS)
        const pastDates = Array.from({ length: DAYS_BACK }, (_, index) => addDays(today, -index - 1))
        const past = await loadDays(id, pastDates, signal)
        if (!past.length) return []

        const recordings = findPastRecordings({ past, upcoming: await loadUpcoming(id, today, signal), root, keep })
        const files = await mapParallel(recordings, async (recording) => {
            const size = await fileSize(id, `${root}/${recording.path}`, signal)
            return size === undefined ? undefined : { ...recording, size }
        })

        return files.filter((file) => file !== undefined)
    }

    /** Deletes exactly the given files, after checking the upcoming playlists once more. */
    async function remove(files: PastRecordingFile[]): Promise<RemovalResult> {
        const context = channelContext()
        if (!context) throw new Error('Channel settings changed')

        const { id, root, today } = context
        const upcoming = await loadUpcoming(id, today, AbortSignal.timeout(SCAN_TIMEOUT_MS))
        const result: RemovalResult = { removed: [], kept: [] }

        for (const file of files) {
            const date = upcomingDate(file.path, upcoming, root)
            if (date) {
                result.kept.push({ file, date })
                continue
            }
            try {
                await authFetch<void>(`/api/file/${id}/remove`, {
                    method: 'POST',
                    headers: configStore.contentType,
                    body: JSON.stringify({ source: `${root}/${file.path}`, recursive: false }),
                })
                result.removed.push(file)
            } catch (error) {
                result.kept.push({ file, error: error instanceof Error ? error.message : String(error) })
            }
        }

        return result
    }

    return { scan, remove }
}
