import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * Delivery status of WhatsApp messages the CRM sent (send_whatsapp). Meta accepts a message first and reports
 * later, through the webhook, whether it was delivered. The status is kept in raw_payload.delivery of the
 * message's row in contact_inquiries.
 */

/** Reports can arrive out of order. A failure on one device does not cancel a delivery on another. */
const RANK = { sent: 1, failed: 2, delivered: 3, read: 4 } as const
export type DeliveryStatus = keyof typeof RANK
export type Delivery = { status: DeliveryStatus; at: string | null; error?: { code: number | null; detail: string | null } }

type MetaStatus = {
  id?: string; status?: string; timestamp?: string
  errors?: { code?: number; title?: string; message?: string; error_data?: { details?: string } }[]
}

const isKnown = (status: string | undefined): status is DeliveryStatus => !!status && Object.hasOwn(RANK, status)
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** Saves the `statuses` of one webhook change. Never throws, so a problem here cannot affect incoming messages. */
export async function saveMessageStatuses(supabase: SupabaseClient, statuses: MetaStatus[]) {
  let saved = 0
  for (const report of statuses) {
    if (!report.id || !isKnown(report.status)) continue
    const error = report.errors?.[0]
    const seconds = Number(report.timestamp)
    const delivery: Delivery = {
      status: report.status,
      at: seconds ? new Date(seconds * 1000).toISOString() : null,
      ...(error ? { error: { code: error.code ?? null, detail: error.error_data?.details ?? error.message ?? error.title ?? null } } : {}),
    }
    try {
      if (await saveOne(supabase, report.id, delivery)) saved++
    } catch (e) {
      console.error('[whatsappStatus] not saved', report.id, report.status, e)
    }
  }
  return saved
}

async function saveOne(supabase: SupabaseClient, id: string, delivery: Delivery) {
  // Meta's report can be faster than saving the message itself, and two reports can arrive together.
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await wait(1000)
    const { data: row, error } = await supabase.from('contact_inquiries').select('id, raw_payload')
      .eq('raw_payload->messageData->>id', id).limit(1).maybeSingle()
    if (error) throw new Error(error.message)
    if (!row) continue
    const current = (row.raw_payload as { delivery?: Delivery }).delivery
    if (current && RANK[current.status] >= RANK[delivery.status]) return false

    // Written only if no other report changed the status in the meantime.
    const update = supabase.from('contact_inquiries').update({ raw_payload: { ...row.raw_payload, delivery } }).eq('id', row.id)
    const { data: updated, error: updateError } = await (current
      ? update.eq('raw_payload->delivery->>status', current.status)
      : update.is('raw_payload->delivery', null)).select('id')
    if (updateError) throw new Error(updateError.message)
    if (updated.length) return true
  }
  return false
}

/** Waits a few seconds for Meta's report on a message that was just sent. */
export async function waitForDelivery(supabase: SupabaseClient, id: string, timeoutMs = 12_000) {
  let latest: Delivery | undefined
  for (const end = Date.now() + timeoutMs; Date.now() < end;) {
    await wait(1500)
    const { data } = await supabase.from('contact_inquiries').select('delivery:raw_payload->delivery')
      .eq('raw_payload->messageData->>id', id).limit(1).maybeSingle()
    latest = (data?.delivery as Delivery | null) ?? latest
    if (latest && latest.status !== 'sent') break
  }
  return latest
}

/** Why Meta did not deliver, in words the user can act on. */
export function failureReason(error: Delivery['error']) {
  switch (error?.code) {
    case 131042: return 'There is a problem with the payment method of the WhatsApp account in Meta Billing Hub (131042).'
    case 131026: return 'The number cannot receive the message: it may not be on WhatsApp, or its app is outdated (131026).'
    case 131047: return 'More than 24 hours passed since the customer last wrote, so only an approved template can be sent (131047).'
    case 131049: return 'Meta limits marketing messages to this customer. Do not resend for at least 24 hours; use the link (131049).'
    default: return `${error?.detail ?? 'Meta gave no reason.'}${error?.code ? ` (${error.code})` : ''}`
  }
}
