import { useBroadcast } from '../stores/broadcast'
import { usePultUi } from '../stores/ui'

/** Спрашивает и перезапускает эфир, чтобы в него попала новая заставка. `false` — отказались или закрыт замок. */
export async function askRestart() {
    const ui = usePultUi()
    if (ui.airLocked) return false
    const agreed = await ui.ask({
        title: 'Перезапустить эфир?',
        text: 'Новая заставка появится только после перезапуска. Эфир прервётся на несколько секунд на всех подключениях.',
        yes: 'Перезапустить',
        danger: true,
    })

    if (agreed) await useBroadcast().restart()
    return agreed
}
