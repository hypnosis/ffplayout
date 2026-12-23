import { gigabytes } from './format.ts'

const MEGABYTE = 1024 ** 2
const GIGABYTE = 1024 ** 3

/** «3,1 ГБ», а меньше гигабайта — «340 МБ». */
export function bytesText(bytes: number) {
    return bytes < GIGABYTE ? `${Math.ceil(bytes / MEGABYTE)} МБ` : `${gigabytes(bytes)} ГБ`
}
