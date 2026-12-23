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

/**
 * Записывает список дня, если на сервере всё ещё та версия, которую мы видели. Возвращает чужую версию, если день
 * изменили в другом окне, иначе `null`. После ошибки можно звать снова: свою запись узнаёт по `sent`.
 */
export async function syncProgram(
    program: ProgramItem[],
    state: SyncState,
    server: PlaylistServer,
): Promise<DayPlaylist | null> {
    const current = await server.read()

    if (snapshot(current) !== state.saved) {
        if (fingerprint(current.program) !== state.sent) return current
        state.saved = snapshot(current)
    }
    state.sent = null

    const wanted = fingerprint(program)
    if (fingerprint(current.program) === wanted) return null

    state.sent = wanted
    await server.write(program)
    const written = await server.read()

    if (fingerprint(written.program) !== wanted) return written
    state.saved = snapshot(written)
    state.sent = null
    return null
}
