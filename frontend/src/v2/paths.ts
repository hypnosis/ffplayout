/**
 * Сервер отрезает от пути начало, если оно совпало с путём хранилища или с именем его корневой папки: внутри
 * `/data/media` путь `media/a.mp4` для него то же, что `a.mp4`. Здесь пути готовятся так, чтобы он отрезал лишь своё.
 */

const clean = (path: string) =>
    path
        .split('/')
        .filter((part) => part !== '' && part !== '.')
        .join('/')

const inside = (path: string, folder: string) => (path.startsWith(`${folder}/`) ? path.slice(folder.length + 1) : null)

/** Каким путём от корня хранилища сервер посчитает `path`. Повторяет `norm_abs_path` из ffplayout. */
export function serverPath(path: string, root: string) {
    const full = clean(root)
    const input = clean(path)

    if (input === full) return ''
    return inside(input, full) ?? inside(input, full.split('/').pop() ?? '') ?? input
}

/** Путь для файловых операций: полный, от него сервер отрежет ровно корень хранилища. */
export function toServerPath(path: string, root: string) {
    const base = root.replace(/\/+$/, '')

    return path ? `${base}/${path}` : base
}

/** Путь для настроек канала. Их сервер обрезает дважды: при записи и при каждом чтении из базы. */
export function toConfigPath(path: string, root: string) {
    return serverPath(path, root) === clean(path) ? path : toServerPath(`${clean(root)}/${path}`, root)
}
