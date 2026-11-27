/** Where the boot notices go. `process.stdout` in the service; a test passes its own to read them. */
export interface Output {
  print(text: string): void
}
