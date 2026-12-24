const STORAGE_KEY = 'upload-batches'
const MAX_STORED = 50
/** Without a connection nobody waits for a removal longer than this. */
const DISCARD_WAIT_MS = 5000

/**
 * Batch ids of unfinished uploads. The server refuses the same file under another id for half an hour, and with
 * the same id it resumes, so the ids outlive the page. Without browser storage they last until a reload.
 */
const known = new Map<string, string>()

function readStored(): Map<string, string> {
    try {
        return new Map(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]'))
    } catch {
        return new Map()
    }
}

function update(change: (batches: Map<string, string>) => void) {
    const stored = readStored()

    change(known)
    change(stored)
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify([...stored].slice(-MAX_STORED)))
    } catch {
        // Storage is full or blocked: this page still remembers the id.
    }
}

export const batchKey = (url: string, file: Pick<File, 'name' | 'size' | 'lastModified'>) =>
    `${url}\0${file.name}\0${file.size}\0${file.lastModified}`

export const findBatch = (uploadKey: string) => known.get(uploadKey) ?? readStored().get(uploadKey)

export const rememberBatch = (uploadKey: string, batchId: string) =>
    update((batches) => {
        // The oldest records are dropped first, so a used one moves to the end.
        batches.delete(uploadKey)
        batches.set(uploadKey, batchId)
    })

export const forgetBatch = (uploadKey: string) => update((batches) => batches.delete(uploadKey))

interface Removal {
    /** The file on the server the cancelled upload was writing. */
    target: string
    uploadKey: string
    batchId: string
    /** Resolves to false when the server cannot remove uploads, and rejects when the outcome is unknown. */
    remove: () => Promise<boolean>
    running?: Promise<void>
}

/** Cancelled uploads that may still be on the server. */
const removals = new Set<Removal>()

function runRemoval(removal: Removal) {
    const { uploadKey, batchId, remove } = removal

    removal.running ??= remove().then(
        (removed) => {
            removals.delete(removal)
            // Without a removal the server still accepts the file only under this id.
            if (removed && findBatch(uploadKey) === batchId) forgetBatch(uploadKey)
        },
        () => (removal.running = undefined),
    )
    return removal.running
}

/** Waits until cancelled uploads of `target` are gone from the server. A failed removal is repeated here. */
export async function whenDiscarded(target: string) {
    const running = [...removals].filter((removal) => removal.target === target).map(runRemoval)
    if (!running.length) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const limit = new Promise<void>((resolve) => (timer = setTimeout(resolve, DISCARD_WAIT_MS)))

    await Promise.race([Promise.all(running), limit])
    clearTimeout(timer)
}

/** Removes a cancelled upload from the server and forgets its id. Never rejects. */
export function discardBatch(removal: Removal) {
    removals.add(removal)
    return whenDiscarded(removal.target)
}
