import { randomId } from '../composables/randomId'

const PREFIX = 'pult-window|'

/** Номер этого окна, после перезагрузки страницы новый. */
export const windowId = randomId()

/** Пока окно открыто, оно держит замок со своим номером. Закроется или упадёт — браузер замок снимет. */
export function holdWindow() {
    void navigator.locks?.request(PREFIX + windowId, () => new Promise(() => {}))
}

/** Номера открытых окон. Без защищённого соединения браузер их не сообщает, тогда список пуст. */
export async function openWindows(): Promise<Set<string>> {
    const { held = [] } = (await navigator.locks?.query()) ?? {}

    return new Set(held.map(({ name = '' }) => name.slice(PREFIX.length)))
}
