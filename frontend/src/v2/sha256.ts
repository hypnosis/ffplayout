const WORDS = 64
const BLOCK = 64

const isPrime = (value: number) => {
    for (let divider = 2; divider * divider <= value; divider++) if (value % divider === 0) return false
    return true
}
const PRIMES = Array.from({ length: 312 }, (_, index) => index + 2)
    .filter(isPrime)
    .slice(0, WORDS)
/** Первые 32 бита дробной части числа. */
const fraction = (value: number) => ((value - Math.floor(value)) * 2 ** 32) | 0
const ROUNDS = PRIMES.map((prime) => fraction(Math.cbrt(prime)))
const INITIAL = PRIMES.slice(0, 8).map((prime) => fraction(Math.sqrt(prime)))

const turn = (value: number, bits: number) => (value >>> bits) | (value << (32 - bits))
const hex = (bytes: Uint8Array) => [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')

/** SHA-256 без `crypto.subtle`: его нет, когда страница открыта по http. */
export function plainSha256(data: Uint8Array): string {
    const padded = new Uint8Array(Math.ceil((data.length + 9) / BLOCK) * BLOCK)
    const view = new DataView(padded.buffer)
    const state = Int32Array.from(INITIAL)
    const words = new Int32Array(WORDS)

    padded.set(data)
    padded[data.length] = 0x80
    view.setBigUint64(padded.length - 8, BigInt(data.length) * 8n)

    for (let block = 0; block < padded.length; block += BLOCK) {
        for (let i = 0; i < 16; i++) words[i] = view.getInt32(block + i * 4)
        for (let i = 16; i < WORDS; i++) {
            const near = words[i - 15]!
            const last = words[i - 2]!
            const low = turn(near, 7) ^ turn(near, 18) ^ (near >>> 3)
            const high = turn(last, 17) ^ turn(last, 19) ^ (last >>> 10)

            words[i] = words[i - 16]! + low + words[i - 7]! + high
        }
        let [a, b, c, d, e, f, g, h] = state as unknown as [
            number,
            number,
            number,
            number,
            number,
            number,
            number,
            number,
        ]

        for (let i = 0; i < WORDS; i++) {
            const choice = (e & f) ^ (~e & g)
            const majority = (a & b) ^ (a & c) ^ (b & c)
            const first = (h + (turn(e, 6) ^ turn(e, 11) ^ turn(e, 25)) + choice + ROUNDS[i]! + words[i]!) | 0
            const second = ((turn(a, 2) ^ turn(a, 13) ^ turn(a, 22)) + majority) | 0

            ;[h, g, f, e, d, c, b, a] = [g, f, e, (d + first) | 0, c, b, a, (first + second) | 0]
        }
        for (const [index, value] of [a, b, c, d, e, f, g, h].entries()) state[index]! += value
    }

    const result = new DataView(new ArrayBuffer(32))
    state.forEach((value, index) => result.setInt32(index * 4, value))
    return hex(new Uint8Array(result.buffer))
}

/** Отпечаток содержимого, 64 шестнадцатеричных знака. */
export async function sha256(data: Uint8Array<ArrayBuffer>): Promise<string> {
    // Вне https свойства нет, хотя тип обещает обратное.
    const subtle = globalThis.crypto?.subtle as SubtleCrypto | undefined

    return subtle ? hex(new Uint8Array(await subtle.digest('SHA-256', data))) : plainSha256(data)
}
