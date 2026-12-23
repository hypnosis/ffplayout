const STORAGE_KEY = 'upload-batches'
const MAX_STORED = 50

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

export const findBatch = (uploadKey: string) => known.get(uploadKey) ?? readStored().get(uploadKey)

export const rememberBatch = (uploadKey: string, batchId: string) =>
    update((batches) => {
        // The oldest records are dropped first, so a used one moves to the end.
        batches.delete(uploadKey)
        batches.set(uploadKey, batchId)
    })

export const forgetBatch = (uploadKey: string) => update((batches) => batches.delete(uploadKey))
