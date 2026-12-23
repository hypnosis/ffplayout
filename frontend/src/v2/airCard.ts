/** Заставка эфира в хранилище браузера: оттуда она открывается и без сети. */
const CACHE_NAME = 'pult-air-card'

/** По этому адресу картинка лежит только в хранилище, на сервер он не уходит. */
const folder = (channel: number) => `/pult-air-card/${channel}/`
const address = (channel: number, path: string) => folder(channel) + encodeURIComponent(path)

/** Хранилище есть только на HTTPS и localhost. Без него и при отказе браузера картинка живёт в памяти. */
async function withCache<T>(use: (cache: Cache) => Promise<T>): Promise<T | undefined> {
    if (!('caches' in globalThis)) return undefined
    try {
        return await use(await caches.open(CACHE_NAME))
    } catch {
        return undefined
    }
}

export function readCard(channel: number, path: string): Promise<Blob | undefined> {
    return withCache(async (cache) => (await cache.match(address(channel, path)))?.blob())
}

/** Прежняя заставка канала больше не нужна и удаляется. */
export async function saveCard(channel: number, path: string, image: Blob) {
    await withCache(async (cache) => {
        await cache.put(address(channel, path), new Response(image))
        for (const { url } of await cache.keys()) {
            const { pathname } = new URL(url)

            if (pathname.startsWith(folder(channel)) && pathname !== address(channel, path)) await cache.delete(url)
        }
    })
}
