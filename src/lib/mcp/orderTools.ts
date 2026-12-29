import type { SupabaseClient } from '@supabase/supabase-js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { fail, json, pdfUrl, READ_ONLY } from '@/lib/mcp/result'

/**
 * Finding quotes and turning them into orders over MCP. create_order does what the הפק הזמנה button does
 * (approveQuoteToOrder in QuotesManager.tsx): the quote stays as it is, and an approved copy of it gets the order.
 * It does not sign the order, send anything to the customer, or issue an invoice.
 */

const ITEM_FIELDS = 'product_name, description, quantity, unit_price, discount_percent, line_total, woo_product_id, woo_product_url, image_url, sort_order'
const QUOTE_FIELDS = 'id, opportunity_id, quote_number, name, status, subtotal, shipping_cost, vat_rate, total_with_vat, created_at'

/** Deals this far along keep their status when another order is created. */
const LATE_STATUSES = ['won', 'pending_payment', 'paid']

type Item = {
  product_name: string; description: string | null; quantity: number; unit_price: number; discount_percent: number | null
  line_total: number; woo_product_id: string | null; woo_product_url: string | null; image_url: string | null; sort_order: number | null
}

const itemsKey = (items: Item[]) =>
  JSON.stringify(items.map(i => [i.product_name, Number(i.quantity), Number(i.unit_price), Number(i.discount_percent ?? 0)]))

export function registerOrderTools(server: McpServer, supabase: SupabaseClient, baseUrl: string) {
  // order_url is the page the CRM opens for an order: the customer signs there, and it has a PDF button.
  const orderLinks = (quoteId: string) => ({
    order_url: `${baseUrl}/orders/${quoteId}/checkout`,
    pdf_url: pdfUrl(baseUrl, 'order', quoteId),
  })

  server.registerTool('search_quotes', {
    title: 'Search quotes (הצעות מחיר)',
    description:
      'Find quotes by number (e.g. Q-0385), id, or the deal they belong to, newest first, with items, totals, order and links. ' +
      'pdf_url is a direct link to the PDF. To find quotes of a customer, take the opportunity id from get_customer or search_opportunities. ' +
      'Quote statuses: draft (טיוטה), approved (the copy that became an order).',
    inputSchema: {
      quote_number: z.string().trim().min(1).max(30).optional(),
      quote_id: z.string().uuid().optional(),
      opportunity_id: z.string().uuid().optional(),
      limit: z.number().int().min(1).max(30).optional().describe('Default 10. Without any filter, returns the latest quotes'),
    },
    annotations: READ_ONLY,
  }, async ({ quote_number, quote_id, opportunity_id, limit = 10 }) => {
    let q = supabase.from('quotes').select(`${QUOTE_FIELDS},
      opportunity:opportunities(id, subject, status, organization:organizations(id, name), contact:contacts(id, name)),
      items:quote_items(product_name, description, quantity, unit_price, discount_percent, line_total, sort_order),
      orders(id, order_number, status, total_amount, signed_at)`)
    if (quote_number) q = q.eq('quote_number', quote_number.toUpperCase())
    if (quote_id) q = q.eq('id', quote_id)
    if (opportunity_id) q = q.eq('opportunity_id', opportunity_id)
    const { data, error } = await q
      .order('created_at', { ascending: false })
      .order('sort_order', { referencedTable: 'quote_items' })
      .limit(limit)
    if (error) return fail(error.message)
    return json({
      returned: data.length,
      quotes: data.map(quote => ({
        ...quote,
        customer_preview_url: `${baseUrl}/quotes/${quote.id}/preview`,
        pdf_url: pdfUrl(baseUrl, 'quote', quote.id),
        ...(quote.orders.length ? { order_links: orderLinks(quote.id) } : {}),
      })),
    })
  })

  server.registerTool('create_order', {
    title: 'Create order from quote (הפקת הזמנה)',
    description:
      'Turns a draft quote into an order waiting for the customer\'s signature, like the הפק הזמנה button in the CRM. ' +
      'The original quote stays a draft, an approved copy of it is attached to the order, and the deal moves to follow-up. ' +
      'Returns order_url, the order page as it opens from the CRM, where the customer signs and the PDF can be exported, and pdf_url, which opens the PDF file directly. ' +
      'Always give the user both as links. Nothing is sent to the customer; to pass it on by WhatsApp, continue with prepare_whatsapp and the returned quote_id. ' +
      'Show the user the customer, items and total and get their approval before calling.',
    inputSchema: {
      quote_id: z.string().uuid().describe('The specific quote to order from: a draft, from create_quote or search_quotes. If the deal has several quotes, ask the user which one'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async ({ quote_id }) => {
    const { data: source, error: sourceError } = await supabase.from('quotes').select(QUOTE_FIELDS).eq('id', quote_id).maybeSingle()
    if (sourceError) return fail(sourceError.message)
    if (!source) return fail('Quote not found.')

    const { data: ownOrders, error: ownError } = await supabase.from('orders').select('order_number, status').eq('quote_id', source.id)
    if (ownError) return fail(ownError.message)
    if (ownOrders.length) return fail(`This quote already has order ${ownOrders[0].order_number ?? ''} (${ownOrders[0].status}). Order link: ${orderLinks(source.id).order_url}`)
    if (source.status !== 'draft') return fail(`Only a draft quote can become an order. This one is ${source.status}.`)

    const { data: items, error: itemsError } = await supabase.from('quote_items').select(ITEM_FIELDS).eq('quote_id', source.id).order('sort_order')
    if (itemsError) return fail(itemsError.message)
    if (!items.length) return fail('The quote has no items.')

    // The draft does not point to its order, so an earlier order from it is recognized by an identical approved copy.
    const orderName = `${source.name} (הזמנה)`
    const { data: copies, error: copiesError } = await supabase.from('quotes')
      .select(`id, orders(order_number, status), items:quote_items(${ITEM_FIELDS})`)
      .eq('opportunity_id', source.opportunity_id).eq('status', 'approved').eq('name', orderName).eq('total_with_vat', source.total_with_vat)
      .order('sort_order', { referencedTable: 'quote_items' })
    if (copiesError) return fail(copiesError.message)
    const earlier = copies.find(c => c.orders.length && itemsKey(c.items as Item[]) === itemsKey(items as Item[]))
    if (earlier) return fail(`An order was already created from this quote: ${earlier.orders[0].order_number ?? ''} (${earlier.orders[0].status}). Order link: ${orderLinks(earlier.id).order_url}. For another identical order, use the CRM.`)

    const { data: copy, error: copyError } = await supabase.from('quotes').insert({
      opportunity_id: source.opportunity_id,
      name: orderName,
      status: 'approved',
      subtotal: source.subtotal,
      vat_rate: source.vat_rate,
      shipping_cost: source.shipping_cost,
      total_with_vat: source.total_with_vat,
      version: 1,
    }).select('id, quote_number').single()
    if (copyError) return fail(`The order was not created: ${copyError.message}`)

    // Removes only the copy this call created.
    const undo = async (message: string) => {
      const { error: undoItems } = await supabase.from('quote_items').delete().eq('quote_id', copy.id)
      const { error: undoQuote } = await supabase.from('quotes').delete().eq('id', copy.id)
      return fail(undoItems || undoQuote
        ? `${message}. Could not clean up quote ${copy.quote_number ?? copy.id}; delete it in the CRM.`
        : `${message}. Nothing was saved.`)
    }

    const now = Date.now()
    const { error: copyItemsError } = await supabase.from('quote_items').insert(
      // The customer preview sorts by created_at, so each row gets a slightly later time.
      (items as Item[]).map((item, index) => ({ ...item, quote_id: copy.id, created_at: new Date(now + index).toISOString() })))
    if (copyItemsError) return undo(`The order was not created: ${copyItemsError.message}`)

    const { data: order, error: orderError } = await supabase.from('orders').insert({
      quote_id: copy.id,
      opportunity_id: source.opportunity_id,
      total_amount: source.total_with_vat || 0,
      status: 'pending_signature',
    }).select('id, order_number, status, total_amount').single()
    if (orderError) return undo(`The order was not created: ${orderError.message}`)

    // The order exists from here on, so a problem with the deal is reported and not undone.
    const { data: deal } = await supabase.from('opportunities').select('status').eq('id', source.opportunity_id).maybeSingle()
    const { error: dealError } = await supabase.from('opportunities').update({
      calculated_value: source.total_with_vat || 0,
      ...(LATE_STATUSES.includes(deal?.status) ? {} : { status: 'followup' }),
    }).eq('id', source.opportunity_id)

    return json({
      ...order,
      quote_id: copy.id,
      quote_number: copy.quote_number,
      created_from_quote: source.quote_number,
      edit_url: `${baseUrl}/opportunities/${source.opportunity_id}`,
      ...orderLinks(copy.id),
      note: 'Waiting for signature. Nothing was sent to the customer.' +
        (dealError ? ' The deal status was not updated; update it in the CRM.' : ''),
    })
  })
}
