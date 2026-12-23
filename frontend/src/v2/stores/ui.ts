import { defineStore } from 'pinia'

import { errorText } from '../api'

const NOTE_MS = 5000
const ERROR_MS = 9000

export interface Note {
    id: number
    text: string
    error: boolean
}

export interface Question {
    title: string
    text?: string
    /** Подпись кнопки согласия. */
    yes: string
    danger?: boolean
}

let lastNote = 0
let answer: ((yes: boolean) => void) | undefined

/** Общее для всех панелей: сообщения, вопрос «да или нет» и видимость «Медиа». */
export const usePultUi = defineStore('pult-ui', {
    state: () => ({
        mediaOpen: true,
        notes: [] as Note[],
        question: null as Question | null,
        /** Замок от случайного нажатия: кнопки эфира и громкость. */
        airLocked: true,
        /** Замок от случайного сдвига: таймлайн и добавление в расписание. */
        timelineLocked: true,
    }),
    actions: {
        say(text: string, error = false) {
            const id = ++lastNote

            // Одно и то же не копим: повтор обновляет время показа.
            this.notes = [...this.notes.filter((note) => note.text !== text), { id, text, error }]
            setTimeout(() => this.dismiss(id), error ? ERROR_MS : NOTE_MS)
        },
        /** `what` — что не получилось: «Папка не создана». */
        fail(what: string, error: unknown) {
            this.say(`${what}: ${errorText(error)}`, true)
        },
        dismiss(id: number) {
            this.notes = this.notes.filter((note) => note.id !== id)
        },
        /** Эфир пошёл — замки закрываются, остановился — открываются. Вызывает только V2View при смене состояния. */
        followAir(running: boolean) {
            this.airLocked = this.timelineLocked = running
        },
        ask(question: Question) {
            this.reply(false)
            this.question = question
            return new Promise<boolean>((resolve) => (answer = resolve))
        },
        reply(yes: boolean) {
            answer?.(yes)
            answer = undefined
            this.question = null
        },
    },
})
