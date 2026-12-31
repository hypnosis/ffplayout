import { TEXTS } from './texts.ts'

/** Столько держится последний кадр, потом его сменяет заставка. */
export const FRAME_HOLD_MS = 5_000
/** Пауза между попытками открыть поток заново. */
export const RETRY_MS = 2_500
/** Столько ждём от попытки картинку: на медленной связи поток открывается не сразу. */
export const ATTEMPT_MS = 12_000
/** Чаще этого поток не открываем, даже если о связи сообщили несколько раз подряд. */
const MIN_ATTEMPT_MS = 1_000

/** Почему нет живой картинки. Короткую заминку не объясняет: `late` — картинки нет дольше `FRAME_HOLD_MS`. */
export function pictureNote(state: { online: boolean; running: boolean | null; late: boolean }): string {
    if (!state.late || state.running === false) return ''
    if (!state.online) return TEXTS.disconnected
    return state.running ? 'Превью задерживается, эфир идёт' : ''
}

interface Actions {
    /** Открыть поток заново, с живого края. */
    reopen: () => void
    /** Картинки нет дольше `FRAME_HOLD_MS`. */
    late: () => void
    /** Нынешняя попытка уже получает данные, прерывать её незачем. */
    arriving: () => boolean
}

/** Следит, идёт ли картинка эфира, и пока она стоит, открывает поток заново. */
export function airPicture({ reopen, late, arriving }: Actions) {
    let stopped = true
    let disposed = false
    let openedAt = Date.now()
    let attempt: ReturnType<typeof setTimeout> | undefined
    let hold: ReturnType<typeof setTimeout> | undefined

    function schedule(delay: number, action = open) {
        clearTimeout(attempt)
        if (disposed) return
        attempt = setTimeout(action, delay)
    }

    function open() {
        openedAt = Date.now()
        schedule(ATTEMPT_MS)
        reopen()
    }

    function openUnlessArriving() {
        if (arriving()) schedule(ATTEMPT_MS)
        else open()
    }

    function cancel() {
        clearTimeout(attempt)
        clearTimeout(hold)
    }

    /** Картинка встала. Повторные вызовы отсчёт не продлевают. */
    function stop() {
        if (stopped || disposed) return
        stopped = true
        hold = setTimeout(late, FRAME_HOLD_MS)
        schedule(RETRY_MS)
    }

    schedule(ATTEMPT_MS)
    return {
        stop,
        fail() {
            stop()
            schedule(Math.max(MIN_ATTEMPT_MS, RETRY_MS - (Date.now() - openedAt)))
        },
        /** Связь вернулась: следующей попытки не ждём. */
        retryNow() {
            if (stopped) schedule(Math.max(0, MIN_ATTEMPT_MS - (Date.now() - openedAt)), openUnlessArriving)
        },
        /** Вкладку снова открыли: пока она была скрыта, картинка стояла не из-за связи. */
        resume() {
            if (!stopped) return
            cancel()
            stopped = false
            stop()
        },
        play() {
            stopped = false
            cancel()
        },
        /** Останавливает попытки, пока вкладка скрыта. */
        cancel,
        /** Экран закрыли: события, которые придут позже, попыток уже не начнут. */
        dispose() {
            disposed = true
            cancel()
        },
    }
}
