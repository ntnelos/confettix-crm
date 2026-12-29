import type { SupabaseClient } from '@supabase/supabase-js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { fail, json, READ_ONLY } from '@/lib/mcp/result'
import { failureReason, waitForDelivery, type Delivery } from '@/lib/whatsappStatus'

/**
 * WhatsApp over MCP: a ready-made wa.me link, and sending from the business number through Meta's Cloud API.
 * A message always carries the link of one quote or order and goes only to the number saved on that deal's contact.
 *
 * Meta accepts free text only within 24 hours of the customer's last message. Otherwise an approved template is
 * needed; the wording of both is registered in WhatsApp Manager and repeated here for the preview and the CRM log.
 */

const GRAPH = 'https://graph.facebook.com/v24.0'
/** 052-8350600. An identifier, not a secret; the secret is META_WHATSAPP_TOKEN. */
const PHONE_NUMBER_ID = '362106153644144'
const BUSINESS_WA_ID = '972528350600'
/** The templates' buttons are registered with this address, so every WhatsApp link uses it. */
const SITE = 'https://confettix-crm.vercel.app'

/** Slightly under 24 hours, so the window does not close between the check and the sending. */
const WINDOW_MS = (24 * 60 - 10) * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

type Kind = 'quote' | 'order'
type Contact = { id: string; name: string | null; mobile: string | null; phone: string | null }

/** International digits for WhatsApp: an Israeli mobile, or a foreign number saved with +. */
export function toWaId(raw: string | null | undefined) {
  const value = (raw ?? '').trim()
  const digits = value.replace(/\D/g, '').replace(/^00/, '')
  const israeli = digits.replace(/^9720?/, '0')
  if (/^05\d{8}$/.test(israeli)) return `972${israeli.slice(1)}`
  return /^(\+|00)/.test(value) && !digits.startsWith('972') && /^[1-9]\d{7,14}$/.test(digits) ? digits : null
}

/** Template values may not be empty or contain line breaks or runs of spaces. */
const oneLine = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim().slice(0, 100)

export function registerWhatsappTools(server: McpServer, supabase: SupabaseClient) {
  const input = {
    quote_id: z.string().uuid().describe('The quote, or for an order the quote_id returned by create_order (in search_quotes: the approved quote that has the order)'),
    document: z.enum(['quote', 'order']).describe('What to send: quote (הצעת מחיר) or order (הזמנה לחתימה)'),
    message: z.string().trim().min(1).max(1000).optional().describe('Different wording, only if the user asked for it. The document link is added when missing'),
  }

  /** Everything about the message, without sending it. */
  async function prepare(quoteId: string, kind: Kind, custom?: string) {
    const { data, error } = await supabase.from('quotes')
      .select('id, quote_number, total_with_vat, orders(order_number, status), opportunity:opportunities(id, organization:organizations(name), contact:contacts(id, name, mobile, phone))')
      .eq('id', quoteId).maybeSingle()
    if (error) return { error: error.message }
    if (!data) return { error: 'Quote not found.' }
    const order = data.orders[0]
    if (kind === 'order' && !order) return { error: 'This quote has no order. Create it with create_order, and use the quote_id it returns.' }

    const deal = data.opportunity as unknown as { organization: { name: string } | null; contact: Contact | null } | null
    const contact = deal?.contact ?? null
    const organization = deal?.organization?.name ?? null
    const to = toWaId(contact?.mobile) ?? toWaId(contact?.phone)

    const path = kind === 'order' ? `${data.id}/checkout` : `${data.id}/preview`
    const url = `${SITE}/${kind === 'order' ? 'orders' : 'quotes'}/${path}`
    const awaitingSignature = kind === 'order' && order.status === 'pending_signature'

    // Same wording as the WhatsApp buttons on the order and quote pages.
    const standard = kind === 'order'
      ? `הצעת מחיר${organization ? ` - ${organization}` : ''}\nלינק להזמנה:\n${url}\n${awaitingSignature ? '\nניתן לחתום דיגיטלית על המסמך' : ''}\nבברכה,\nקונפטיקס`
      : `שלום,\n\nמצורפת הצעת המחיר שלנו:\n${url}\n\nבברכה,\nקונפטיקס`
    const text = !custom ? standard : custom.includes(url) ? custom : `${custom}\n\n${url}`

    const name = oneLine(contact?.name) || oneLine(organization) || 'רב'
    const number = oneLine(data.quote_number)
    const total = Number(data.total_with_vat ?? 0).toLocaleString('en-US', { maximumFractionDigits: 2 })
    // The order template asks for a signature, so it does not fit an order that was already signed.
    const template = kind === 'order'
      ? awaitingSignature ? {
          name: 'order_ready_to_sign', values: [name, number, total],
          text: `שלום ${name},\nההזמנה שלך מקונפטיקס מוכנה לצפייה ולחתימה.\nמספר: ${number}\nסה"כ כולל מע"מ: ${total} ₪\nבברכה, קונפטיקס`,
        } : null
      : {
          name: 'quote_ready_to_view', values: [name, number],
          text: `שלום ${name},\nהצעת המחיר שלך מקונפטיקס מוכנה לצפייה.\nמספר: ${number}\nבברכה, קונפטיקס`,
        }

    // When did this number last write to us?
    let windowOpen = false
    if (to) {
      const since = new Date(Date.now() - DAY_MS).toISOString()
      const incoming = await Promise.all(['contact_inquiries', 'lead_messages'].map(table =>
        supabase.from(table).select('sent_at:raw_payload->messageData->>timestamp')
          .eq('raw_payload->>typeWebhook', 'incomingMessageReceived')
          .eq('raw_payload->messageData->>from', to)
          .gte('created_at', since).order('created_at', { ascending: false }).limit(1)))
      const failed = incoming.find(r => r.error)
      if (failed) return { error: failed.error!.message }
      windowOpen = incoming.some(r => (r.data as unknown as { sent_at: string | null }[])
        .some(m => Number(m.sent_at) * 1000 > Date.now() - WINDOW_MS))
    }

    const link = (body: string) => `https://wa.me/${to ?? ''}?text=${encodeURIComponent(body)}`
    return { kind, quote: data, contact, to, path, url, text, template, windowOpen, link: link(text) }
  }

  server.registerTool('prepare_whatsapp', {
    title: 'Prepare WhatsApp message (וואטסאפ)',
    description:
      'Prepares a WhatsApp message with the link of a quote or an order, without sending it. ' +
      'Returns the recipient, the text, and whatsapp_link: a link that opens the chat with the text already written, so the user only taps send. ' +
      'Give the user whatsapp_link as a clickable link. direct_send says whether send_whatsapp can send it from the business number, and with which wording.',
    inputSchema: input,
    annotations: READ_ONLY,
  }, async ({ quote_id, document, message }) => {
    const p = await prepare(quote_id, document, message)
    if ('error' in p) return fail(p.error!)
    const blocked = !p.to ? 'The contact has no mobile number in the CRM. The link opens without a recipient.'
      : !process.env.META_WHATSAPP_TOKEN ? 'Direct sending is not set up (META_WHATSAPP_TOKEN). Use the link.'
      : p.windowOpen || p.template ? null
      : 'This order was already signed and the customer has not written in the last 24 hours. Use the link.'
    return json({
      quote_number: p.quote.quote_number,
      recipient: { name: p.contact?.name ?? null, to: p.to },
      message: p.text,
      whatsapp_link: p.link,
      direct_send: blocked ? { available: false, reason: blocked } : {
        available: true,
        wording: p.windowOpen ? p.text : `${p.template!.text}\n[כפתור עם קישור למסמך]`,
        note: p.windowOpen
          ? 'The customer wrote in the last 24 hours, so the message above is sent as is.'
          : 'More than 24 hours since the customer last wrote, so WhatsApp allows only this approved wording. Custom wording works only through the link.',
      },
    })
  })

  server.registerTool('send_whatsapp', {
    title: 'Send WhatsApp message (שליחת וואטסאפ)',
    description:
      'Sends a quote or order link to the customer by WhatsApp from the business number 052-8350600. This really sends a message and cannot be undone. ' +
      'Always call prepare_whatsapp first, show the user the recipient name, number and direct_send.wording, and send only after they approve that message. ' +
      'delivery in the result says whether it reached the phone. If it was not sent, give the user whatsapp_link instead. Never repeat a call by yourself.',
    inputSchema: {
      ...input,
      to: z.string().describe('recipient.to from prepare_whatsapp, as approved by the user. Other numbers are refused'),
      resend: z.boolean().optional().describe('true only if the user asked to send the same document again'),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, async ({ quote_id, document, message, to, resend }) => {
    const p = await prepare(quote_id, document, message)
    if ('error' in p) return fail(p.error!)
    const notSent = (reason: string) => json({ sent: false, reason, whatsapp_link: p.link })

    const token = process.env.META_WHATSAPP_TOKEN
    if (!p.to || !p.contact) return notSent('The contact has no mobile number in the CRM.')
    if (to.replace(/\D/g, '') !== p.to) return notSent('The number is not the one saved on the contact. Only the saved number can be used; to change it, update the contact in the CRM.')
    if (!token) return notSent('Direct sending is not set up (META_WHATSAPP_TOKEN).')
    if (!p.windowOpen && !p.template) return notSent('This order was already signed and the customer has not written in the last 24 hours.')
    if (!p.windowOpen && message) return notSent('Custom wording can be sent only within 24 hours of the customer\'s last message. Use the link, or send without message.')

    if (!resend) {
      const { data: earlier, error } = await supabase.from('contact_inquiries').select('created_at, delivery:raw_payload->delivery')
        .eq('contact_id', p.contact.id)
        .eq('raw_payload->crmDocument->>quote_id', p.quote.id).eq('raw_payload->crmDocument->>kind', document)
        .gte('created_at', new Date(Date.now() - DAY_MS).toISOString()).order('created_at', { ascending: false }).limit(20)
      if (error) return fail(error.message)
      // A message that failed never reached the customer, so it may be sent again.
      const reached = earlier.find(m => (m.delivery as Delivery | null)?.status !== 'failed')
      if (reached) return notSent(`This was already sent at ${reached.created_at}. Ask the user whether to send it again.`)
    }

    const content = p.windowOpen
      ? { type: 'text', text: { body: p.text, preview_url: true } }
      : {
          type: 'template',
          template: {
            name: p.template!.name,
            language: { code: 'he' },
            components: [
              { type: 'body', parameters: p.template!.values.map(text => ({ type: 'text', text })) },
              { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: p.path }] },
            ],
          },
        }

    let id: string | undefined
    try {
      const response = await fetch(`${GRAPH}/${PHONE_NUMBER_ID}/messages`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to: p.to, ...content }),
        signal: AbortSignal.timeout(20_000),
        cache: 'no-store',
      })
      const result = await response.json().catch(() => null)
      if (result?.error || (!response.ok && response.status < 500)) {
        const { code, message: detail } = result?.error ?? {}
        console.error('[send_whatsapp] refused', response.status, code, detail)
        return notSent(
          code === 190 ? 'The WhatsApp access token is invalid or expired.'
          : code === 10 || (code >= 200 && code <= 299) ? 'The WhatsApp access token has no permission to send messages.'
          : code === 132001 || code === 132015 ? 'The WhatsApp template is not approved yet, or was paused.'
          : `WhatsApp refused the message: ${detail ?? response.status}${code ? ` (${code})` : ''}`)
      }
      id = result?.messages?.[0]?.id
    } catch (error) {
      console.error('[send_whatsapp] no answer', error)
    }
    if (!id) return fail('WhatsApp did not confirm the message, so it may or may not have been sent. Ask the user to check the chat on the phone before trying again.')

    const sentText = p.windowOpen ? p.text : `${p.template!.text}\n${p.url}`
    // Stored like the messages sent from the phone, so it shows as an outgoing bubble in the contact's page.
    const { error: logError } = await supabase.from('contact_inquiries').insert({
      contact_id: p.contact.id,
      source: 'whatsapp',
      message: sentText,
      lead_id: null,
      raw_payload: {
        provider: 'meta',
        typeWebhook: 'outgoingAPIMessageReceived',
        senderData: { chatId: `${p.to}@c.us`, sender: `${BUSINESS_WA_ID}@c.us`, senderName: p.contact.name, chatName: p.contact.name },
        messageData: { id, to: p.to, from: BUSINESS_WA_ID, type: 'text', text: { body: sentText }, timestamp: String(Math.floor(Date.now() / 1000)) },
        crmDocument: { quote_id: p.quote.id, kind: document },
      },
    })
    if (logError) console.error('[send_whatsapp] log failed', logError.message)

    const delivery = logError ? undefined : await waitForDelivery(supabase, id)
    if (delivery?.status === 'failed') return notSent(`WhatsApp accepted the message but did not deliver it. ${failureReason(delivery.error)}`)
    const delivered = delivery?.status === 'delivered' || delivery?.status === 'read'

    return json({
      sent: true,
      delivery: delivered ? 'delivered' : 'not confirmed yet',
      recipient: { name: p.contact.name, to: p.to },
      message: sentText,
      note: (delivered ? 'Delivered to the customer\'s phone.'
        : 'WhatsApp accepted the message, but has not confirmed delivery. Tell the user so, and check later with whatsapp_status. The customer\'s phone may be off.') +
        (logError ? ' It was sent but not recorded in the CRM, so do not send it again.' : ''),
    })
  })

  server.registerTool('whatsapp_status', {
    title: 'WhatsApp delivery status (סטטוס מסירה)',
    description:
      'Whether WhatsApp messages sent with send_whatsapp reached the customer: sent (accepted, not delivered yet), delivered, read, or failed with the reason. ' +
      'unknown means no report was received. Messages sent through whatsapp_link or from the phone are not included.',
    inputSchema: {
      quote_id: z.string().uuid().optional().describe('Only messages with this quote or order. Without it, returns the latest messages'),
      limit: z.number().int().min(1).max(30).optional().describe('Default 10'),
    },
    annotations: READ_ONLY,
  }, async ({ quote_id, limit = 10 }) => {
    let q = supabase.from('contact_inquiries')
      .select('created_at, document:raw_payload->crmDocument, delivery:raw_payload->delivery, to:raw_payload->messageData->>to, contact:contacts(name)')
      .not('raw_payload->crmDocument', 'is', null)
    if (quote_id) q = q.eq('raw_payload->crmDocument->>quote_id', quote_id)
    const { data, error } = await q.order('created_at', { ascending: false }).limit(limit)
    if (error) return fail(error.message)
    return json({
      returned: data.length,
      messages: data.map(m => {
        const delivery = m.delivery as Delivery | null
        return {
          sent_at: m.created_at,
          recipient: { name: (m.contact as unknown as { name: string | null } | null)?.name ?? null, to: m.to },
          document: m.document,
          status: delivery?.status ?? 'unknown',
          status_at: delivery?.at ?? null,
          ...(delivery?.status === 'failed' ? { reason: failureReason(delivery.error) } : {}),
        }
      }),
    })
  })
}
