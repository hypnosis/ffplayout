export interface DayPlaylist {
    date: string
    program: { source: string }[]
}

export interface PastRecording {
    /** Storage-relative path. */
    path: string
    name: string
    /** Last broadcast day, YYYY-MM-DD. */
    date: string
}

interface Selection {
    past: DayPlaylist[]
    upcoming: DayPlaylist[]
    root: string
    /** Files and folders that are never offered, such as the filler or the logo. */
    keep: string[]
}

const segments = (path: string) => path.split(/[\\/]+/).filter((part) => part && part !== '.')

/** Comparison key: the same name may be stored composed or decomposed. */
const key = (path: string) => path.normalize('NFC')

/** Path below the storage root, or undefined for URLs and files outside of it. */
export function storageRelative(path: string, root: string): string | undefined {
    if (!path || /^[a-z][a-z0-9+.-]*:\/\//i.test(path)) return undefined

    const parts = segments(path)
    if (parts.includes('..')) return undefined

    if (/^[\\/]/.test(path)) {
        const base = segments(root)
        if (!base.length || base.some((part, index) => part !== parts[index])) return undefined
        return parts.slice(base.length).join('/') || undefined
    }

    return parts.join('/') || undefined
}

/** Every storage path mentioned anywhere in a value: clips, audio tracks, graphics. */
function mentionedPaths(value: unknown, root: string): string[] {
    if (typeof value === 'string') {
        const path = storageRelative(value, root)
        if (!path) return []
        // The server also accepts paths that start with the storage folder's own name.
        const folder = `${segments(root).at(-1)}/`
        return path.startsWith(folder) ? [key(path), key(path.slice(folder.length))] : [key(path)]
    }
    if (value && typeof value === 'object') {
        return Object.values(value).flatMap((entry) => mentionedPaths(entry, root))
    }
    return []
}

/** One folder equals or contains the other. */
export function foldersOverlap(a: string, b: string): boolean {
    const [first, second] = [segments(a), segments(b)]
    const shared = Math.min(first.length, second.length)
    return first.slice(0, shared).join('/') === second.slice(0, shared).join('/')
}

function covers(entries: Iterable<string>, path: string): boolean {
    for (const entry of entries) {
        if (path === entry || path.startsWith(`${entry}/`)) return true
    }
    return false
}

/** First upcoming day that uses the file. */
export function upcomingDate(path: string, upcoming: DayPlaylist[], root: string): string | undefined {
    return upcoming
        .filter((day) => covers(mentionedPaths(day.program, root), key(path)))
        .map((day) => day.date)
        .sort()[0]
}

/** Files that were scheduled on a past day and are not needed any more, oldest first. */
export function findPastRecordings({ past, upcoming, root, keep }: Selection): PastRecording[] {
    const needed = new Set(mentionedPaths([upcoming.map((day) => day.program), keep], root))
    const found = new Map<string, PastRecording>()

    for (const { date, program } of past) {
        for (const { source } of program) {
            const path = storageRelative(source, root)
            if (!path || covers(needed, key(path))) continue

            const known = found.get(key(path))
            if (!known || known.date < date) {
                found.set(key(path), { path, name: path.split('/').at(-1) ?? path, date })
            }
        }
    }

    return [...found.values()].sort((a, b) => a.date.localeCompare(b.date) || a.path.localeCompare(b.path))
}

/** The channel's current broadcast day: it starts at `dayStart` seconds, not at midnight. */
export function broadcastDate(now: Date, timezone: string, dayStart: number): string {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: timezone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).format(new Date(now.getTime() - dayStart * 1000))
}

export function addDays(date: string, days: number): string {
    const day = new Date(`${date}T00:00:00Z`)
    day.setUTCDate(day.getUTCDate() + days)
    return day.toISOString().slice(0, 10)
}

/** Splits a long list into its start and end; the middle is shown on demand. */
export function collapseMiddle<T>(items: T[], limit = 6, head = 3, tail = 2): { head: T[]; middle: T[]; tail: T[] } {
    if (items.length <= limit) return { head: items, middle: [], tail: [] }
    return { head: items.slice(0, head), middle: items.slice(head, -tail), tail: items.slice(-tail) }
}
