import { NextResponse, NextRequest } from 'next/server'
import { searchProducts } from '@/lib/products'

export const dynamic = 'force-dynamic'

export async function GET(request: NextRequest) {
  const q = request.nextUrl.searchParams.get('q')

  if (!q) {
    return NextResponse.json({ error: 'Search query is required' }, { status: 400 })
  }

  try {
    return NextResponse.json({ products: await searchProducts(q) })
  } catch (error: any) {
    console.error('Failed to search products:', error)
    const status = error.status || 500
    const detail = error.body || error.message || 'Failed to search products'
    return NextResponse.json({ error: `Product search responded with status ${status}`, detail }, { status })
  }
}
