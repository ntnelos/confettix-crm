import type { SupabaseClient } from '@supabase/supabase-js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { searchProducts } from '@/lib/products'
import { fail, json, READ_ONLY } from '@/lib/mcp/result'

/**
 * Quote tools exposed over MCP. create_quote is the only tool that writes: it adds a draft quote
 * (and, when asked, the deal it belongs to). Nothing here edits or deletes existing records,
 * sends anything to the customer, or opens an order.
 */

/** Same rate and formula as recalculateQuote in QuotesManager.tsx. */
const VAT_RATE = 18
const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100

/** Links and images appear on the page the customer sees, so only the shop's own addresses are accepted. */
const shopUrl = z.string().refine(value => {
  try {
    const { protocol, hostname } = new URL(value)
    return protocol === 'https:' &&
      (hostname === 'confettix.co.il' || hostname.endsWith('.confettix.co.il') || hostname === 'confettix-web.vercel.app')
  } catch {
    return false
  }
}, 'Must be an https address of the Confettix site, as returned by search_products')

const itemSchema = z.object({
  product_name: z.string().trim().min(1).max(300),
  description: z.string().max(2000).optional().describe('Shown to the customer under the product'),
  quantity: z.number().int().min(1),
  unit_price: z.number().min(0).describe('Price per unit in ILS, before VAT'),
  discount_percent: z.number().min(0).max(100).optional(),
  product_id: z.string().optional().describe('id from search_products'),
  product_url: shopUrl.optional().describe('permalink from search_products'),
  image_url: shopUrl.optional().describe('image_url from search_products'),
})

export function registerQuoteTools(server: McpServer, supabase: SupabaseClient, baseUrl: string) {
  server.registerTool('search_products', {
    title: 'Search product catalog',
    description: 'Find products in the Confettix shop catalog, with price, link and image, to use as items in create_quote. For stock levels use search_inventory.',
    inputSchema: {
      query: z.string().min(2).describe('Product name, usually in Hebrew'),
      limit: z.number().int().min(1).max(30).optional(),
    },
    annotations: { ...READ_ONLY, openWorldHint: true },
  }, async ({ query, limit = 10 }) => {
    try {
      return json({ products: await searchProducts(query, limit) })
    } catch {
      return fail('The product catalog did not respond. Try again, or add the item without catalog details.')
    }
  })

  server.registerTool('create_quote', {
    title: 'Create quote (הצעת מחיר)',
    description:
      'Creates a DRAFT quote with its items and returns its number, totals and links. It is not sent to the customer. ' +
      'Attach it to an existing deal with opportunity_id (from search_opportunities or get_customer), or open a new deal with new_opportunity. ' +
      'Prefer an existing open deal when there is one. ' +
      `Prices are per unit in ILS before VAT; ${VAT_RATE}% VAT is added to the total. ` +
      'Never guess a price, quantity or customer: ask the user. Show the user the customer, items, prices and shipping and get their approval before calling. ' +
      'Every call creates another quote, so do not repeat a call that succeeded.',
    inputSchema: {
      opportunity_id: z.string().uuid().optional().describe('Existing deal. Pass this or new_opportunity, not both'),
      new_opportunity: z.object({
        contact_id: z.string().uuid().describe('Contact from search_customers'),
        subject: z.string().trim().min(1).max(300).describe('Deal subject, e.g. מארזי ראש השנה לעובדים'),
      }).optional(),
      name: z.string().trim().min(1).max(200).optional().describe('Internal quote name. Default: הצעת מחיר and today\'s date'),
      items: z.array(itemSchema).min(1).max(50),
      shipping_cost: z.number().min(0).optional().describe('Shipping in ILS before VAT (default 0)'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async ({ opportunity_id, new_opportunity, name, items, shipping_cost = 0 }) => {
    if (!opportunity_id === !new_opportunity) return fail('Pass exactly one of opportunity_id or new_opportunity.')

    const lines = items.map(i => {
      const discount = i.discount_percent ?? 0
      return { ...i, discount, line_total: round2(i.quantity * i.unit_price * (1 - discount / 100)) }
    })
    const subtotal = round2(lines.reduce((sum, l) => sum + l.line_total, 0))
    const total = round2((subtotal + shipping_cost) * (1 + VAT_RATE / 100))

    // 1. The deal: check the existing one, or open a new one for a known contact.
    let opportunityId = opportunity_id
    if (opportunity_id) {
      const { data, error } = await supabase.from('opportunities').select('id').eq('id', opportunity_id).maybeSingle()
      if (error) return fail(error.message)
      if (!data) return fail('Opportunity not found.')
    } else {
      const { data: contact, error: contactError } = await supabase.from('contacts')
        .select('id, organization_id').eq('id', new_opportunity!.contact_id).maybeSingle()
      if (contactError) return fail(contactError.message)
      if (!contact) return fail('Contact not found.')
      const { data, error } = await supabase.from('opportunities').insert({
        subject: new_opportunity!.subject,
        status: 'new',
        contact_id: contact.id,
        organization_id: contact.organization_id,
        calculated_value: total,
      }).select('id').single()
      if (error) return fail(`The deal was not created: ${error.message}`)
      opportunityId = data.id
    }

    // Removes only the rows this call created, so a failure does not leave half a quote behind.
    let quoteId: string | null = null
    const undo = async (message: string) => {
      const errors: string[] = []
      if (quoteId) {
        const { error } = await supabase.from('quotes').delete().eq('id', quoteId)
        if (error) errors.push(`quote ${quoteId}`)
      }
      if (new_opportunity) {
        const { error } = await supabase.from('opportunities').delete().eq('id', opportunityId!)
        if (error) errors.push(`opportunity ${opportunityId}`)
      }
      return fail(errors.length
        ? `${message}. Could not clean up ${errors.join(' and ')}; delete it in the CRM.`
        : `${message}. Nothing was saved.`)
    }

    // 2. The quote. The database assigns quote_number.
    const today = new Date().toLocaleDateString('he-IL', { timeZone: 'Asia/Jerusalem' })
    const { data: quote, error: quoteError } = await supabase.from('quotes').insert({
      opportunity_id: opportunityId,
      name: name ?? `הצעת מחיר ${today}`,
      status: 'draft',
      subtotal,
      shipping_cost,
      vat_rate: VAT_RATE,
      total_with_vat: total,
      version: 1,
    }).select('id, quote_number, name, status, subtotal, shipping_cost, vat_rate, total_with_vat').single()
    if (quoteError) return undo(`The quote was not created: ${quoteError.message}`)
    quoteId = quote.id

    // 3. The items. The customer preview sorts by created_at, so each row gets a slightly later time.
    const now = Date.now()
    const { data: savedItems, error: itemsError } = await supabase.from('quote_items').insert(
      lines.map((l, index) => ({
        quote_id: quote.id,
        product_name: l.product_name,
        description: l.description ?? '',
        quantity: l.quantity,
        unit_price: l.unit_price,
        discount_percent: l.discount,
        line_total: l.line_total,
        woo_product_id: l.product_id ?? null,
        woo_product_url: l.product_url ?? null,
        image_url: l.image_url ?? null,
        sort_order: index,
        created_at: new Date(now + index).toISOString(),
      }))
    ).select('product_name, quantity, unit_price, discount_percent, line_total')
    if (itemsError) return undo(`The items were not saved: ${itemsError.message}`)

    return json({
      ...quote,
      items: savedItems,
      opportunity_id: opportunityId,
      opportunity_created: Boolean(new_opportunity),
      edit_url: `${baseUrl}/opportunities/${opportunityId}`,
      customer_preview_url: `${baseUrl}/quotes/${quote.id}/preview`,
      note: 'Draft only. Nothing was sent to the customer.',
    })
  })
}
