export function errorMessage(e: unknown): string {
  if (e && typeof e === 'object' && 'shortMessage' in e && typeof e.shortMessage === 'string') return e.shortMessage
  if (e instanceof Error) return e.message
  return String(e)
}
