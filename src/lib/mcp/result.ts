/** Helpers shared by the MCP tool modules. */

export const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const

export const json = (data: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
})

export const fail = (message: string) => ({
  content: [{ type: 'text' as const, text: message }],
  isError: true,
})

/** Direct link to the document as a PDF file (src/app/api/documents/[quoteId]/[type]/route.ts). */
export const pdfUrl = (baseUrl: string, type: 'quote' | 'order', quoteId: string) =>
  `${baseUrl}/api/documents/${quoteId}/${type}`
