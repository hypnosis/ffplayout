import type { DayPlaylist, ProgramItem } from './types.ts'

/** Что известно о плейлисте дня на сервере. */
export interface SyncState {
    /** Содержимое, каким мы его видели в последний раз. */
    saved: string
    /** Отпечаток отправленного списка, пока сервер его не подтвердил. */
    sent: string | null
}

export interface PlaylistServer {
    read: () => Promise<DayPlaylist>
    write: (program: ProgramItem[]) => Promise<unknown>
}

export function snapshot(day: DayPlaylist) {
    return JSON.stringify(day.program)
}

/** Поля, которые решают, что и когда выйдет. Остальные сервер дописывает и убирает сам. */
export function fingerprint(program: readonly ProgramItem[]) {
    const milliseconds = (seconds: number) => Math.round(seconds * 1000)

    return JSON.stringify(
        program.map((item) => [item.source, milliseconds(item.in), milliseconds(item.out), item.title ?? '']),
    )
}

/** Читает день. `null` — пока шёл ответ, `state` изменилось, и он мог устареть. */
export async function readUnchanged(read: PlaylistServer['read'], state: () => readonly unknown[]) {
    const before = state()
    const playlist = await read()
    const after = state()

    return before.every((item, index) => item === after[index]) ? playlist : null
}

/**
 * Записывает список дня, если на сервере всё ещё та версия, которую мы видели. `build` собирает список по свежей версии,
 * `null` — вместе они не помещаются. Возвращает версию сервера, если выбирать между ней и нашей должен человек, иначе
 * `null`. После ошибки можно звать снова: свою запись узнаёт по `sent`.
 */
export async function syncProgram(
    build: (current: DayPlaylist) => ProgramItem[] | null,
    state: SyncState,
    server: PlaylistServer,
): Promise<DayPlaylist | null> {
    const current = await server.read()
    const seen = snapshot(current) === state.saved || fingerprint(current.program) === state.sent
    const program = build(current)
    if (!program) return current
    const wanted = fingerprint(program)
    const same = fingerprint(current.program) === wanted
    // Такой же список из другого окна — не повод для вопроса.
    if (!seen && !same) return current

    state.saved = snapshot(current)
    state.sent = null
    if (same) return null

    state.sent = wanted
    await server.write(program)
    const written = await server.read()

    if (fingerprint(written.program) !== wanted) return written
    state.saved = snapshot(written)
    state.sent = null
    return null
}
