/** Какой интерфейс открывать с главной страницы. */
const KEY = 'ffplayout-interface'

export type InterfaceChoice = 'new' | 'old'

export function interfaceChoice(): InterfaceChoice {
    return localStorage.getItem(KEY) === 'old' ? 'old' : 'new'
}

export function chooseInterface(choice: InterfaceChoice) {
    localStorage.setItem(KEY, choice)
}
