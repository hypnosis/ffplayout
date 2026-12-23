import dayjs from 'dayjs'
import 'dayjs/locale/ru.js'

const two = (value: number) => String(value).padStart(2, '0')
const DAY = 86400

/** «13:24», сутки по кругу. */
export function hoursMinutes(seconds: number) {
    const value = ((Math.floor(seconds + 0.001) % DAY) + DAY) % DAY

    return `${two(Math.floor(value / 3600))}:${two(Math.floor(value / 60) % 60)}`
}

/** «13:24:12», время на часах. */
export function clockText(seconds: number) {
    return `${hoursMinutes(seconds)}:${two((((Math.floor(seconds) % DAY) + DAY) % DAY) % 60)}`
}

/** «1:24:12», сколько прошло или осталось. */
export function timer(seconds: number) {
    const value = Math.max(0, Math.floor(seconds + 0.001))

    return `${Math.floor(value / 3600)}:${two(Math.floor(value / 60) % 60)}:${two(value % 60)}`
}

/** Секунды из «1:24:12», «24:12» или «12». `null` — это не время. */
export function parseTimer(text: string) {
    const parts = text.trim().split(':')

    if (parts.length > 3 || !parts.every((part) => /^\d{1,5}$/.test(part))) return null
    return parts.reduce((sum, part) => sum * 60 + Number(part), 0)
}

/** «1 ч 20 мин», «30 с». */
export function lengthText(seconds: number) {
    if (seconds < 59.5) return `${Math.max(0, Math.round(seconds))} с`
    const total = Math.round(seconds / 60)
    const hours = Math.floor(total / 60)
    const minutes = total % 60

    return [hours && `${hours} ч`, (minutes || !hours) && `${minutes} мин`].filter(Boolean).join(' ')
}

/** «Сегодня», «Завтра», «24 декабря». */
export function dayName(date: string, today: string) {
    if (date === today) return 'Сегодня'
    if (date === shiftDay(today, 1)) return 'Завтра'
    if (date === shiftDay(today, -1)) return 'Вчера'
    return dayjs(date).locale('ru').format('D MMMM')
}

export function shiftDay(date: string, days: number) {
    return dayjs(date).add(days, 'day').format('YYYY-MM-DD')
}

/** Сколько дней от `from` до `to`, назад — с минусом. */
export function daysBetween(from: string, to: string) {
    return Math.round((Date.parse(to) - Date.parse(from)) / (DAY * 1000))
}

/** «1 ролик», «3 ролика», «12 роликов». */
export function clipCount(count: number) {
    const form = new Intl.PluralRules('ru').select(count)

    return `${count} ${form === 'one' ? 'ролик' : form === 'few' ? 'ролика' : 'роликов'}`
}

const GIGABYTE = 1024 ** 3

/** «3,1» — гигабайты с одним знаком, большие числа целиком. */
export function gigabytes(bytes: number) {
    const value = bytes / GIGABYTE

    return value.toLocaleString('ru-RU', { maximumFractionDigits: value < 100 ? 1 : 0 })
}
