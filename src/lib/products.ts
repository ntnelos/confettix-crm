import https from 'https'

// The new Confettix site. It answers in the shape WooCommerce did, with the same product ids.
// This address keeps working also after confettix.co.il moves to the new site.
const PRODUCTS_URL = process.env.PRODUCTS_SEARCH_URL || 'https://confettix-web.vercel.app/crm-products.json'

export type CatalogProduct = {
  id: string
  name: string
  price: number
  regular_price: number
  sku: string
  permalink: string
  image_url: string | null
  short_description: string
  description: string
}

const stripHtml = (html: string) => html.replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim()

/** The most products the site returns for one search. It has no paging. */
export const CATALOG_MAX = 100

/**
 * Searches the site catalog the way the site's own catalog page does: name, categories, excerpt and description,
 * singular and plural, with or without quote marks. A product without a price is in no price range.
 * Rejects with { status, body } when the site answers with an error.
 */
export async function searchProducts(
  q: string,
  { limit = 10, minPrice, maxPrice }: { limit?: number; minPrice?: number; maxPrice?: number } = {}
): Promise<CatalogProduct[]> {
  const url = new URL(PRODUCTS_URL)
  url.searchParams.append('search', q)
  url.searchParams.append('per_page', String(limit))
  if (minPrice !== undefined) url.searchParams.append('min_price', String(minPrice))
  if (maxPrice !== undefined) url.searchParams.append('max_price', String(maxPrice))

  const data = await new Promise<any>((resolve, reject) => {
    https.get(url, {
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (compatible; ConfettixCRM/1.0)',
        'Accept': 'application/json',
        'Accept-Language': 'he-IL,he;q=0.9,en-US;q=0.8',
        'Cache-Control': 'no-cache',
      }
    }, (res) => {
      // Decode as a stream: a Hebrew letter can be split between two chunks.
      res.setEncoding('utf8')
      let body = ''
      res.on('data', chunk => body += chunk)
      res.on('end', () => {
        if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
          try {
            resolve(JSON.parse(body))
          } catch {
            reject(new Error('Failed to parse JSON response'))
          }
        } else {
          reject({ status: res.statusCode, body })
        }
      })
    }).on('error', (e) => reject(e))
  })

  return data.map((item: any) => ({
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
}
