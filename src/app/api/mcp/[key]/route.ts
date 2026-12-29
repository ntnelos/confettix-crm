import crypto from 'crypto'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { registerCrmTools } from '@/lib/mcp/crmTools'

/**
 * MCP endpoint for Claude / Claude Duet: reads the CRM, creates draft quotes and orders, and sends their links by WhatsApp.
 * Connector URL: https://<crm-domain>/api/mcp/<MCP_ACCESS_KEY>
 * The key in the path is the only protection, so keep the URL private.
 */

export const maxDuration = 60

/** Constant-time comparison of the key in the URL with MCP_ACCESS_KEY. */
function isAuthorized(key: string) {
  const expected = process.env.MCP_ACCESS_KEY
  if (!expected || expected.length < 32) return false
  const a = crypto.createHash('sha256').update(key).digest()
  const b = crypto.createHash('sha256').update(expected).digest()
  return crypto.timingSafeEqual(a, b)
}

async function handle(request: Request, ctx: { params: Promise<{ key: string }> }) {
  const { key } = await ctx.params
  // 404, not 401, so the endpoint does not reveal that it exists.
  if (!isAuthorized(key)) return new Response('Not found', { status: 404 })

  // Stateless: a fresh server per request, which suits serverless functions.
  const server = new McpServer(
    { name: 'confettix-crm', version: '1.4.0' },
    {
      instructions:
        'Access to the Confettix CRM (corporate gifts business, data mostly in Hebrew). Everything is read-only except create_quote, create_order and send_whatsapp. ' +
        'Start with search_customers to resolve a customer, search_orders / get_order for orders, ' +
        'sales_summary for totals, list_invoices for invoices, search_inventory for stock. ' +
        'To make a quote (הצעת מחיר): search_customers, find the open deal with get_customer, search_products for catalog items, ' +
        'confirm the details with the user, then create_quote. ' +
        'When the customer accepts a quote: search_quotes to find it, confirm with the user, then create_order. ' +
        'Quotes and orders have a pdf_url: give it to the user as a link when they ask for the PDF. ' +
        'To pass a quote or order to the customer by WhatsApp: prepare_whatsapp, show the user the recipient and wording, and give the link; ' +
        'call send_whatsapp only after the user approved sending that message, and whatsapp_status to check that it arrived. Nothing else reaches the customer. ' +
        'Amounts are in ILS (₪).',
    }
  )
  registerCrmTools(server, new URL(request.url).origin)

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  })
  await server.connect(transport)
  try {
    return await transport.handleRequest(request)
  } finally {
    await transport.close()
    await server.close()
  }
}

export { handle as GET, handle as POST, handle as DELETE }
