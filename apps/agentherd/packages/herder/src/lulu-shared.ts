// Retired local-only commands must not forward their payloads to a model.
export function isSharedCommand(text: string): boolean {
  return /^[/／](?:共享|改共享|查共享|撤回共享)/u.test(text.trimStart());
}
