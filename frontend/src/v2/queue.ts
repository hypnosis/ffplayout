/**
 * Очередь из одного места. Пока идёт `current()`, ждёт одна команда, сколько бы раз её ни позвали, и выполняется, когда
 * освободится.
 */
export function createQueue(current: () => Promise<unknown> | undefined) {
    let waiting: Promise<boolean> | undefined

    return (task: () => Promise<boolean>): Promise<boolean> => {
        if (!current()) return task()
        const wait = async () => {
            for (let busy = current(); busy; busy = current()) await busy
            waiting = undefined
            return task()
        }

        return (waiting ??= wait())
    }
}
