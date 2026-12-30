/** Chats written while their transcript is still in `sub_chats`: the mover takes them first. */
let listener: ((subChatId: string) => void) | null = null

export function onWritten(next: ((subChatId: string) => void) | null): void {
  listener = next
}

export function noteWritten(subChatId: string): void {
  listener?.(subChatId)
}
