import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { pageToPdf } from '@/lib/pdf'

/**
 * A quote or an order as a PDF file: /api/documents/<quoteId>/quote or /order.
 * Open to anyone with the link, like the preview and signing pages it prints.
 */

export const maxDuration = 60

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

const DOCUMENTS = {
  quote: { path: (id: string) => `/quotes/${id}/preview`, ready: '.quote-doc', title: 'הצעת מחיר', ascii: 'quote' },
  order: { path: (id: string) => `/orders/${id}/checkout?mode=readOnly`, ready: '.print-only-layout', title: 'הזמנה', ascii: 'order' },
} as const

export async function GET(request: NextRequest, { params }: { params: Promise<{ quoteId: string; type: string }> }) {
  const { quoteId, type } = await params
  const doc = Object.hasOwn(DOCUMENTS, type) ? DOCUMENTS[type as keyof typeof DOCUMENTS] : null
  if (!doc || !UUID.test(quoteId)) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  const supabase = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { persistSession: false } }
  )
  // Checked before the browser starts, so an unknown id costs nothing.
  const { data: quote } = await supabase.from('quotes').select('quote_number').eq('id', quoteId).maybeSingle()
  if (!quote) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  if (type === 'order') {
    const { data: orders } = await supabase.from('orders').select('id').eq('quote_id', quoteId).limit(1)
    if (!orders?.length) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }

  try {
    const pdf = await pageToPdf(new URL(doc.path(quoteId), request.nextUrl.origin).href, doc.ready)
    const number = quote.quote_number ?? quoteId.slice(0, 8)
    return new Response(pdf as BodyInit, {
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `inline; filename="${doc.ascii}-${number}.pdf"; filename*=UTF-8''${encodeURIComponent(`${doc.title} ${number}.pdf`)}`,
        'Cache-Control': 'private, no-store',
        'X-Robots-Tag': 'noindex',
      },
    })
  } catch (error) {
    console.error('PDF failed:', error)
    return NextResponse.json({ error: 'The PDF could not be created. Try again.' }, { status: 500 })
  }
}
