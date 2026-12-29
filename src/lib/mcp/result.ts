/** Helpers shared by the MCP tool modules. */

export const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const

export const json = (data: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
})

export const fail = (message: string) => ({
  content: [{ type: 'text' as const, text: message }],
  isError: true,
})
