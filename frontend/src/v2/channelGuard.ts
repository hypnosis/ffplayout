/** Канал, на котором надо остаться, или `null`. `visible` — пульт сейчас на экране и может спросить. */
type ChannelGuard = (next: number | undefined, visible: boolean) => Promise<number | null>

let guard: ChannelGuard | null = null

/** Пульт загружается отдельно от роутера, поэтому сам сообщает ему, кого спрашивать. */
export function guardChannel(next: ChannelGuard) {
    guard = next
}

export async function channelToKeep(next: number | undefined, visible: boolean): Promise<number | null> {
    return guard ? guard(next, visible) : null
}
