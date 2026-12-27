import { NextResponse, NextRequest } from 'next/server'
import https from 'https'

export const dynamic = 'force-dynamic'

// The new Confettix site. It answers in the shape WooCommerce did, with the same product ids.
// This address keeps working also after confettix.co.il moves to the new site.
const PRODUCTS_URL = process.env.PRODUCTS_SEARCH_URL || 'https://confettix-web.vercel.app/crm-products.json'

export async function GET(request: NextRequest) {
  const q = request.nextUrl.searchParams.get('q')

  if (!q) {
    return NextResponse.json({ error: 'Search query is required' }, { status: 400 })
  }

  try {
    const url = new URL(PRODUCTS_URL)
    url.searchParams.append('search', q)
    url.searchParams.append('per_page', '10')

    const fetchWooCommerce = (): Promise<any> => {
      return new Promise((resolve, reject) => {
        https.get(url, {
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'Mozilla/5.0 (compatible; ConfettixCRM/1.0)',
            'Accept': 'application/json',
            'Accept-Language': 'he-IL,he;q=0.9,en-US;q=0.8',
            'Cache-Control': 'no-cache',
          }
        }, (res) => {
          let data = ''
          res.on('data', chunk => data += chunk)
          res.on('end', () => {
            if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
              try {
                resolve(JSON.parse(data))
              } catch (e) {
                reject(new Error('Failed to parse JSON response'))
              }
            } else {
              reject({ status: res.statusCode, body: data })
            }
          })
        }).on('error', (e) => reject(e))
      })
    }

    const data = await fetchWooCommerce()
    
    // Transform into a simplified structure for the CRM frontend
    const stripHtml = (html: string) => html.replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim()

    const products = data.map((item: any) => ({
      id: item.id.toString(),
      name: item.name,
      price: parseFloat(item.price || '0'),
      regular_price: parseFloat(item.regular_price || '0'),
      sku: item.sku || '',
      permalink: item.permalink,
      image_url: item.images && item.images.length > 0 ? item.images[0].src : null,
      // description first, short_description as fallback
      short_description: stripHtml(item.short_description || ''),
      description: stripHtml(item.description || item.short_description || '')
    }))

    return NextResponse.json({ products })

  } catch (error: any) {
    console.error('Failed to search products:', error)
    const status = error.status || 500
    const detail = error.body || error.message || 'Failed to search products'
    return NextResponse.json({ error: `Product search responded with status ${status}`, detail }, { status })
  }
}
