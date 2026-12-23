import { defineStore } from 'pinia'

import { errorText } from '../api'

const NOTE_MS = 5000
const ERROR_MS = 9000
/** Столько видна плашка с кнопкой. */
const OFFER_MS = 8000

export interface Note {
    id: number
    text: string
    error: boolean
    /** Кнопка в плашке. */
    action?: NoteAction
}

export interface NoteAction {
    label: string
    run: () => void
}

/** Функция — для чисел, которые меняются, пока вопрос на экране. */
export type LiveText = string | (() => string)

export interface Choice {
    title: LiveText
    text?: LiveText
    /** Подписи кнопок, главная первая. Пустой список — согласиться нельзя, остаётся только «Отмена». */
    options: LiveText[] | (() => LiveText[])
    /** Подпись кнопки отказа вместо «Отмена». */
    cancel?: LiveText
    /** Пока `true`, кнопки согласия не нажимаются. */
    waiting?: () => boolean
    danger?: boolean
    /** Без кнопки «Отмена». Закрыть такой вопрос можно нажатием мимо него или Esc. */
    noCancel?: boolean
}

export interface Question extends Omit<Choice, 'options' | 'noCancel'> {
    /** Подпись кнопки согласия. */
    yes: string
}

export const textOf = (text: LiveText) => (typeof text === 'function' ? text() : text)
export const optionsOf = ({ options }: Choice) => (typeof options === 'function' ? options() : options)

let lastNote = 0
let offerTimer: ReturnType<typeof setTimeout> | undefined
let answer: ((option: number | null) => void) | undefined

/** Общее для всех панелей: сообщения, вопрос и видимость «Медиа». */
export const usePultUi = defineStore('pult-ui', {
    state: () => ({
        mediaOpen: true,
        notes: [] as Note[],
        question: null as Choice | null,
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
        /** Плашка с кнопкой: одна на экране, новая сменяет прежнюю. */
        offer(text: string, action: NoteAction) {
            this.withdraw()
            this.notes = [...this.notes, { id: ++lastNote, text, error: false, action }]
            this.resumeOffer()
        },
        /** Убирает плашку с кнопкой: после следующей правки она уже о другом. */
        withdraw() {
            this.holdOffer()
            this.notes = this.notes.filter((note) => !note.action)
        },
        /** Под мышью и в фокусе плашка не исчезает. */
        holdOffer() {
            clearTimeout(offerTimer)
        },
        resumeOffer() {
            this.holdOffer()
            offerTimer = setTimeout(() => this.withdraw(), OFFER_MS)
        },
        /** `what` — что не получилось: «Папка не создана». */
        fail(what: string, error: unknown) {
            const text = errorText(error)

            this.say(`${what}: ${text.charAt(0).toLowerCase()}${text.slice(1)}`, true)
        },
        dismiss(id: number) {
            this.notes = this.notes.filter((note) => note.id !== id)
        },
        /** Эфир пошёл — замки закрываются, остановился — открываются. Вызывает только V2View при смене состояния. */
        followAir(running: boolean) {
            this.airLocked = this.timelineLocked = running
        },
        async ask({ yes, ...question }: Question) {
            return (await this.choose({ ...question, options: [yes] })) !== null
        },
        /** Номер нажатой кнопки, `null` — закрыли без выбора. */
        choose(question: Choice) {
            this.reply(null)
            this.question = question
            return new Promise<number | null>((resolve) => (answer = resolve))
        },
        reply(option: number | null) {
            answer?.(option)
            answer = undefined
            this.question = null
        },
    },
})
