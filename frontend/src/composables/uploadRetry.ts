/** Largest file the server accepts. Keep in sync with `MAX_UPLOAD_SIZE` in `crates/app/src/file/upload.rs`. */
export const MAX_UPLOAD_GB = 12
export const MAX_UPLOAD_BYTES = MAX_UPLOAD_GB * 1024 ** 3

/** Pauses between attempts. Together they outlast a short network drop or a server restart. */
const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 15_000, 30_000]

const RETRY_STATUS = [408, 425, 429, 500, 502, 503, 504]

export class UploadError extends Error {
    readonly status: number

    constructor(message: string, status: number) {
        super(message)
        this.status = status
    }
}

/**
 * Tells whether a refused repeat means that the file is already complete on the server.
 * The server also answers 409 to disk errors, so the text has to match as well.
 */
export function isFinishedEarlier(interrupted: boolean, status: number, message: string) {
    return interrupted && status === 409 && /^File '.*' already exists$/.test(message)
}

interface RetryOptions {
    /** Whether the session is still valid, so a 401 only means that the token refresh failed for now. */
    isLoggedIn: () => boolean
    /** Returns true once the whole upload was given up. */
    isStopped?: () => boolean
    wait?: (ms: number) => Promise<unknown>
    /** Ends a pause early and rejects with the abort reason. */
    signal?: AbortSignal
}

/**
 * Sends an upload request again after network failures and transient server errors.
 * `interrupted` tells whether an earlier attempt may have reached the server without its answer arriving.
 */
export async function sendWithRetry(
    send: () => Promise<Response>,
    {
        isLoggedIn,
        isStopped = () => false,
        signal,
        wait = (ms) =>
            new Promise((resolve) => {
                setTimeout(resolve, ms)
                signal?.addEventListener('abort', resolve, { once: true })
            }),
    }: RetryOptions,
): Promise<{ response: Response; interrupted: boolean }> {
    let interrupted = false

    for (let attempt = 0; ; attempt++) {
        const delay = RETRY_DELAYS_MS[attempt]
        const last = delay === undefined

        try {
            const response = await send()
            const transient = RETRY_STATUS.includes(response.status) || (response.status === 401 && isLoggedIn())
            if (!transient || last || isStopped()) return { response, interrupted }
            if (response.status >= 500) interrupted = true
        } catch (error) {
            // fetch reports network failures as TypeError; anything else is not worth repeating.
            if (!(error instanceof TypeError) || last || isStopped()) throw error
            interrupted = true
        }

        await wait(delay)
        signal?.throwIfAborted()
    }
}
