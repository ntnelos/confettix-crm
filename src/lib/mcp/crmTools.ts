import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { registerOrderTools } from '@/lib/mcp/orderTools'
import { registerWhatsappTools } from '@/lib/mcp/whatsappTools'
import { registerQuoteTools } from '@/lib/mcp/quoteTools'
import { fail, json, READ_ONLY } from '@/lib/mcp/result'

/**
 * CRM tools exposed over MCP (used by Claude / Claude Duet as a connector).
 * Every tool in this file only SELECTs. The tools that write are in quoteTools.ts (create_quote) and orderTools.ts (create_order).
 */

const getServiceClient = () =>
  createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { persistSession: false } }
  )

const ORDER_STATUSES = 'Known order statuses: pending_signature (ממתין לחתימה), signed (נחתם), pending (ממתין לתשלום), paid (שולם), cancelled (בוטל).'
const OPPORTUNITY_STATUSES = 'Known opportunity statuses: new (חדש), followup (במעקב), won (זכייה), pending_payment (ממתין לתשלום), paid (סגור/שולם), lost (בוטל / סגור).'
const INVOICE_STATUSES = 'Known invoice statuses: draft, pending, issued (הופקה), paid, cancelled. Types: invoice (חשבונית מס), invoice_receipt (חשבונית מס/קבלה), receipt (קבלה).'

const limitParam = (def = 25, max = 100) =>
  z.number().int().min(1).max(max).optional().describe(`Max rows to return (default ${def}, max ${max})`)
const dateParam = (what: string) =>
  z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe(`${what} (YYYY-MM-DD)`)

/** Removes characters that would break a PostgREST or() filter. */
const clean = (s: string) => s.replace(/[,()*%\\]/g, ' ').trim()
const digitsOnly = (s: string) => s.replace(/\D/g, '')
/** Inclusive end of day for a YYYY-MM-DD date. */
const endOfDay = (d: string) => `${d}T23:59:59.999Z`

/** Fetches every row of a query, 1000 at a time (Supabase caps a single response). */
async function fetchAll<T>(build: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>) {
  const rows: T[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build(from, from + 999)
    if (error) throw new Error(error.message)
    rows.push(...(data ?? []))
    if (!data || data.length < 1000) break
  }
  return rows
}

/** Finds organization and contact ids whose name / email / phone / company number matches. */
async function findCustomerIds(supabase: SupabaseClient, query: string, cap = 200) {
  const q = clean(query)
  const digits = digitsOnly(query)
  const orgFilters = [`name.ilike.%${q}%`, `invoice_company_name.ilike.%${q}%`]
  if (digits.length >= 5) orgFilters.push(`company_number.ilike.%${digits}%`)

  const [orgs, contacts] = await Promise.all([
    supabase.from('organizations').select('id, name, company_number').or(orgFilters.join(',')).limit(cap),
    supabase.from('contacts').select('id, name, email, mobile, phone, organization_id')
      .or([`name.ilike.%${q}%`, `email.ilike.%${q}%`].join(',')).limit(cap),
  ])
  if (orgs.error) throw new Error(orgs.error.message)
  if (contacts.error) throw new Error(contacts.error.message)

  let contactRows = contacts.data ?? []
  // Phones are stored in mixed formats (050-..., +972...), so match on the trailing digits.
  if (digits.length >= 7) {
    const tail = digits.slice(-7)
    const { data, error } = await supabase.from('contacts')
      .select('id, name, email, mobile, phone, organization_id')
      .or(`mobile.ilike.%${tail.slice(-4)}%,phone.ilike.%${tail.slice(-4)}%`).limit(1000)
    if (error) throw new Error(error.message)
    const byPhone = (data ?? []).filter(c =>
      digitsOnly(c.mobile ?? '').endsWith(tail) || digitsOnly(c.phone ?? '').endsWith(tail))
    const seen = new Set(contactRows.map(c => c.id))
    contactRows = contactRows.concat(byPhone.filter(c => !seen.has(c.id)))
  }
  return { organizations: orgs.data ?? [], contacts: contactRows }
}

/** Opportunity ids that belong to the matched customers. */
async function opportunityIdsForCustomer(supabase: SupabaseClient, query: string) {
  const { organizations, contacts } = await findCustomerIds(supabase, query)
  const orgIds = organizations.map(o => o.id)
  const contactIds = contacts.map(c => c.id)
  if (!orgIds.length && !contactIds.length) return []
  const filters: string[] = []
  if (orgIds.length) filters.push(`organization_id.in.(${orgIds.join(',')})`)
  if (contactIds.length) filters.push(`contact_id.in.(${contactIds.join(',')})`)
  const rows = await fetchAll<{ id: string }>((from, to) =>
    supabase.from('opportunities').select('id').or(filters.join(',')).range(from, to))
  return rows.map(r => r.id)
}

const ORDER_SELECT = `id, order_number, status, total_amount, created_at, signed_at, notes,
  opportunity:opportunities(id, reference_number, subject, status, payment_method, payment_date, expected_delivery,
    organization:organizations(id, name), contact:contacts(id, name, mobile, email)),
  quote:quotes(id, quote_number, subtotal, shipping_cost, vat_rate, total_with_vat)`

export function registerCrmTools(server: McpServer, baseUrl: string) {
  const supabase = getServiceClient()
  registerQuoteTools(server, supabase, baseUrl)
  registerOrderTools(server, supabase, baseUrl)
  registerWhatsappTools(server, supabase)

  server.registerTool('search_customers', {
    title: 'Search customers',
    description: 'Find customers in the Confettix CRM: organizations (companies) and contacts (people). Matches name, email, phone (any format) or company number (ח.פ). Use the returned ids with get_customer.',
    inputSchema: {
      query: z.string().min(2).describe('Name, email, phone or company number, in Hebrew or English'),
      limit: limitParam(20, 50),
    },
    annotations: READ_ONLY,
  }, async ({ query, limit = 20 }) => {
    const { organizations, contacts } = await findCustomerIds(supabase, query, limit)
    return json({ organizations: organizations.slice(0, limit), contacts: contacts.slice(0, limit) })
  })

  server.registerTool('get_customer', {
    title: 'Get customer profile',
    description: 'Full profile of one organization or contact: details, contacts, delivery addresses, opportunities (deals) and orders with totals. Pass organization_id or contact_id from search_customers.',
    inputSchema: {
      organization_id: z.string().uuid().optional(),
      contact_id: z.string().uuid().optional(),
    },
    annotations: READ_ONLY,
  }, async ({ organization_id, contact_id }) => {
    if (!organization_id && !contact_id) return fail('Pass organization_id or contact_id.')

    let orgId = organization_id
    let contact = null
    if (contact_id) {
      const { data, error } = await supabase.from('contacts')
        .select('id, name, email, mobile, phone, notes, unsubscribed, organization_id, created_at').eq('id', contact_id).maybeSingle()
      if (error) return fail(error.message)
      if (!data) return fail('Contact not found.')
      contact = data
      orgId = orgId ?? data.organization_id ?? undefined
    }

    const [org, contacts, addresses] = orgId
      ? await Promise.all([
        supabase.from('organizations').select('id, name, company_number, invoice_company_name, industry, website, employee_count, general_info, created_at').eq('id', orgId).maybeSingle(),
        supabase.from('contacts').select('id, name, email, mobile, phone').eq('organization_id', orgId).limit(100),
        supabase.from('delivery_addresses').select('label, street, city, zip_code, contact_name, contact_phone, notes').eq('organization_id', orgId),
      ])
      : [null, null, null]

    const oppFilter = orgId && !contact_id ? `organization_id.eq.${orgId}` : `contact_id.eq.${contact_id}`
    const { data: opps, error: oppErr } = await supabase.from('opportunities')
      .select('id, reference_number, subject, status, calculated_value, payment_method, payment_date, expected_delivery, created_at')
      .or(oppFilter).order('created_at', { ascending: false }).limit(200)
    if (oppErr) return fail(oppErr.message)

    const oppIds = (opps ?? []).map(o => o.id)
    const { data: orders, error: ordErr } = oppIds.length
      ? await supabase.from('orders').select('id, order_number, status, total_amount, created_at, opportunity_id')
        .in('opportunity_id', oppIds).order('created_at', { ascending: false })
      : { data: [], error: null }
    if (ordErr) return fail(ordErr.message)

    const active = (orders ?? []).filter(o => o.status !== 'cancelled')
    return json({
      organization: org?.data ?? null,
      contact,
      contacts: contacts?.data ?? [],
      delivery_addresses: addresses?.data ?? [],
      summary: {
        opportunities: oppIds.length,
        orders: active.length,
        orders_total_amount: active.reduce((s, o) => s + Number(o.total_amount ?? 0), 0),
        paid_total_amount: active.filter(o => o.status === 'paid').reduce((s, o) => s + Number(o.total_amount ?? 0), 0),
        first_order: active.at(-1)?.created_at ?? null,
        last_order: active[0]?.created_at ?? null,
      },
      orders: orders ?? [],
      opportunities: opps ?? [],
    })
  })

  server.registerTool('search_orders', {
    title: 'Search orders',
    description: `List orders (הזמנות) with customer, deal and quote totals. Filter by status, creation date range, customer and amount. ${ORDER_STATUSES} total_amount is the order amount stored in the CRM; quote.total_with_vat includes VAT.`,
    inputSchema: {
      status: z.string().optional().describe('Order status to filter by'),
      from: dateParam('Created on or after'),
      to: dateParam('Created on or before'),
      customer: z.string().optional().describe('Organization or contact name, email or phone'),
      min_amount: z.number().optional(),
      max_amount: z.number().optional(),
      limit: limitParam(),
    },
    annotations: READ_ONLY,
  }, async ({ status, from, to, customer, min_amount, max_amount, limit = 25 }) => {
    let q = supabase.from('orders').select(ORDER_SELECT, { count: 'exact' })
    if (customer) {
      const ids = await opportunityIdsForCustomer(supabase, customer)
      if (!ids.length) return json({ total: 0, orders: [], note: 'No customer matched.' })
      q = q.in('opportunity_id', ids)
    }
    if (status) q = q.eq('status', status)
    if (from) q = q.gte('created_at', from)
    if (to) q = q.lte('created_at', endOfDay(to))
    if (min_amount !== undefined) q = q.gte('total_amount', min_amount)
    if (max_amount !== undefined) q = q.lte('total_amount', max_amount)
    const { data, error, count } = await q.order('created_at', { ascending: false }).limit(limit)
    if (error) return fail(error.message)
    return json({ total: count, returned: data?.length ?? 0, orders: data })
  })

  server.registerTool('get_order', {
    title: 'Get order details',
    description: 'One order with everything around it: customer, deal, quote with line items (products, quantities, prices), invoices and delivery address. Pass order_id or order_number.',
    inputSchema: {
      order_id: z.string().uuid().optional(),
      order_number: z.string().optional(),
    },
    annotations: READ_ONLY,
  }, async ({ order_id, order_number }) => {
    if (!order_id && !order_number) return fail('Pass order_id or order_number.')
    let q = supabase.from('orders').select(`${ORDER_SELECT},
      delivery_address:delivery_addresses(label, street, city, zip_code, contact_name, contact_phone, notes)`)
    q = order_id ? q.eq('id', order_id) : q.eq('order_number', order_number!)
    const { data: order, error } = await q.maybeSingle()
    if (error) return fail(error.message)
    if (!order) return fail('Order not found.')

    const quoteId = (order.quote as { id?: string } | null)?.id
    const [items, invoices] = await Promise.all([
      quoteId
        ? supabase.from('quote_items').select('product_name, description, quantity, unit_price, discount_percent, line_total, woo_product_url')
          .eq('quote_id', quoteId).order('sort_order')
        : Promise.resolve({ data: [], error: null }),
      supabase.from('invoices').select('invoice_number, type, amount, status, issued_at, pdf_url').eq('order_id', order.id),
    ])
    return json({ ...order, items: items.data ?? [], invoices: invoices.data ?? [] })
  })

  server.registerTool('search_opportunities', {
    title: 'Search opportunities (deals)',
    description: `List opportunities / deals (הזדמנויות) with their customer. Filter by status, creation date range, subject text or customer. ${OPPORTUNITY_STATUSES}`,
    inputSchema: {
      status: z.string().optional(),
      from: dateParam('Created on or after'),
      to: dateParam('Created on or before'),
      query: z.string().optional().describe('Text in the subject or reference number'),
      customer: z.string().optional().describe('Organization or contact name, email or phone'),
      limit: limitParam(),
    },
    annotations: READ_ONLY,
  }, async ({ status, from, to, query, customer, limit = 25 }) => {
    let q = supabase.from('opportunities').select(`id, reference_number, subject, status, calculated_value, lead_source,
      payment_method, payment_date, expected_delivery, description, created_at,
      organization:organizations(id, name), contact:contacts(id, name, mobile)`, { count: 'exact' })
    if (customer) {
      const ids = await opportunityIdsForCustomer(supabase, customer)
      if (!ids.length) return json({ total: 0, opportunities: [], note: 'No customer matched.' })
      q = q.in('id', ids)
    }
    if (status) q = q.eq('status', status)
    if (from) q = q.gte('created_at', from)
    if (to) q = q.lte('created_at', endOfDay(to))
    if (query) q = q.or(`subject.ilike.%${clean(query)}%,reference_number.ilike.%${clean(query)}%`)
    const { data, error, count } = await q.order('created_at', { ascending: false }).limit(limit)
    if (error) return fail(error.message)
    return json({ total: count, returned: data?.length ?? 0, opportunities: data })
  })

  server.registerTool('list_invoices', {
    title: 'List invoices',
    description: `List invoices and receipts issued through Morning (חשבונית ירוקה), with their order and customer. ${INVOICE_STATUSES}`,
    inputSchema: {
      status: z.string().optional(),
      type: z.string().optional(),
      from: dateParam('Issued on or after'),
      to: dateParam('Issued on or before'),
      limit: limitParam(),
    },
    annotations: READ_ONLY,
  }, async ({ status, type, from, to, limit = 25 }) => {
    let q = supabase.from('invoices').select(`invoice_number, type, amount, status, issued_at, pdf_url,
      order:orders(id, order_number, status, opportunity:opportunities(subject, organization:organizations(name), contact:contacts(name)))`, { count: 'exact' })
    if (status) q = q.eq('status', status)
    if (type) q = q.eq('type', type)
    if (from) q = q.gte('issued_at', from)
    if (to) q = q.lte('issued_at', endOfDay(to))
    const { data, error, count } = await q.order('issued_at', { ascending: false, nullsFirst: false }).limit(limit)
    if (error) return fail(error.message)
    return json({ total: count, returned: data?.length ?? 0, invoices: data })
  })

  server.registerTool('sales_summary', {
    title: 'Sales summary',
    description: `Totals of orders for a period, grouped by month, customer or product. Cancelled orders are excluded unless you filter by status. ${ORDER_STATUSES} Use it for questions like "how much did we sell in March", "top customers this year", "best-selling products".`,
    inputSchema: {
      group_by: z.enum(['month', 'customer', 'product']),
      from: dateParam('Orders created on or after'),
      to: dateParam('Orders created on or before'),
      status: z.string().optional().describe('Only orders with this status, e.g. paid'),
      top: limitParam(20, 200).describe('How many groups to return, largest first (default 20; month grouping returns all)'),
    },
    annotations: READ_ONLY,
  }, async ({ group_by, from, to, status, top = 20 }) => {
    type Row = {
      id: string; total_amount: number | null; created_at: string; status: string; quote_id: string | null
      opportunity: { organization: { name: string } | null; contact: { name: string } | null } | null
    }
    const orders = await fetchAll<Row>((a, b) => {
      let q = supabase.from('orders').select('id, total_amount, created_at, status, quote_id, opportunity:opportunities(organization:organizations(name), contact:contacts(name))')
      if (status) q = q.eq('status', status)
      else q = q.neq('status', 'cancelled')
      if (from) q = q.gte('created_at', from)
      if (to) q = q.lte('created_at', endOfDay(to))
      return q.order('created_at').range(a, b) as unknown as PromiseLike<{ data: Row[] | null; error: { message: string } | null }>
    })

    const groups = new Map<string, { orders: number; total_amount: number; quantity?: number }>()
    const add = (key: string, amount: number, quantity?: number) => {
      const g = groups.get(key) ?? { orders: 0, total_amount: 0, ...(quantity !== undefined ? { quantity: 0 } : {}) }
      g.orders += 1
      g.total_amount += amount
      if (quantity !== undefined) g.quantity = (g.quantity ?? 0) + quantity
      groups.set(key, g)
    }

    if (group_by === 'product') {
      const quoteIds = [...new Set(orders.map(o => o.quote_id).filter(Boolean))] as string[]
      for (let i = 0; i < quoteIds.length; i += 200) {
        const { data, error } = await supabase.from('quote_items')
          .select('product_name, quantity, line_total').in('quote_id', quoteIds.slice(i, i + 200))
        if (error) return fail(error.message)
        for (const it of data ?? []) add(it.product_name ?? '(ללא שם)', Number(it.line_total ?? 0), Number(it.quantity ?? 0))
      }
    } else {
      for (const o of orders) {
        const key = group_by === 'month'
          ? o.created_at.slice(0, 7)
          : o.opportunity?.organization?.name ?? o.opportunity?.contact?.name ?? '(ללא לקוח)'
        add(key, Number(o.total_amount ?? 0))
      }
    }

    const sorted = [...groups.entries()]
    if (group_by === 'month') sorted.sort(([a], [b]) => a.localeCompare(b))
    else sorted.sort(([, a], [, b]) => b.total_amount - a.total_amount)
    const rows = (group_by === 'month' ? sorted : sorted.slice(0, top))
      .map(([key, v]) => ({ [group_by]: key, ...v, total_amount: Math.round(v.total_amount * 100) / 100 }))
    return json({
      period: { from: from ?? null, to: to ?? null },
      orders_counted: orders.length,
      grand_total_amount: Math.round(orders.reduce((s, o) => s + Number(o.total_amount ?? 0), 0) * 100) / 100,
      note: group_by === 'product' ? 'Product totals are quote line totals (before VAT); orders = number of order lines.' : undefined,
      groups: rows,
    })
  })

  server.registerTool('search_inventory', {
    title: 'Search inventory',
    description: 'Products in stock (מלאי) with quantity per location (מחסן, סטודיו), category, cost and expiration date.',
    inputSchema: {
      query: z.string().optional().describe('Text in the product name, description or tags'),
      low_stock_below: z.number().optional().describe('Only products whose total quantity is below this'),
      limit: limitParam(50, 200),
    },
    annotations: READ_ONLY,
  }, async ({ query, low_stock_below, limit = 50 }) => {
    let q = supabase.from('items').select('id, name, description, category, tags, cost, expiration_date, inventory_levels(location, quantity, location_note)')
    if (query) q = q.or(`name.ilike.%${clean(query)}%,description.ilike.%${clean(query)}%`)
    const { data, error } = await q.order('name').limit(500)
    if (error) return fail(error.message)
    let items = (data ?? []).map(i => ({
      ...i,
      total_quantity: (i.inventory_levels as { quantity: number | null }[] ?? []).reduce((s, l) => s + Number(l.quantity ?? 0), 0),
    }))
    if (low_stock_below !== undefined) items = items.filter(i => i.total_quantity < low_stock_below)
    return json({ returned: Math.min(items.length, limit), items: items.slice(0, limit) })
  })

  server.registerTool('list_leads', {
    title: 'List leads',
    description: 'Incoming leads (לידים) from the website and WhatsApp, with source, requested gift type, quantity, status and UTM campaign.',
    inputSchema: {
      status: z.string().optional(),
      source: z.string().optional().describe('e.g. website, whatsapp'),
      from: dateParam('Received on or after'),
      to: dateParam('Received on or before'),
      limit: limitParam(),
    },
    annotations: READ_ONLY,
  }, async ({ status, source, from, to, limit = 25 }) => {
    let q = supabase.from('leads').select(`id, source, sender_name, sender_phone, sender_email, company_name, message, gift_type,
      estimated_quantity, status, is_existing_customer, rejection_note, created_at, utm_source, utm_medium, utm_campaign,
      rejection_reason:lead_rejection_reasons(*)`, { count: 'exact' })
    if (status) q = q.eq('status', status)
    if (source) q = q.eq('source', source)
    if (from) q = q.gte('created_at', from)
    if (to) q = q.lte('created_at', endOfDay(to))
    const { data, error, count } = await q.order('created_at', { ascending: false }).limit(limit)
    if (error) return fail(error.message)
    return json({ total: count, returned: data?.length ?? 0, leads: data })
  })
}
