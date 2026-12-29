'use client'

import { useEffect, useState, type ReactNode } from 'react'
import { createClient } from '@/lib/supabase/client'

/**
 * The bar above a quote or an order. Customers see only the PDF button; sharing is for signed-in CRM users.
 * Links opened from WhatsApp run in its built-in browser, which may ignore window.open, prompt, alert and print,
 * so the buttons here are ordinary links and give their feedback on the button itself.
 */

/** For display only: the page itself is open to anyone with the link. */
function useIsStaff() {
  const [isStaff, setIsStaff] = useState(false)
  useEffect(() => {
    createClient().auth.getSession().then(({ data }) => setIsStaff(Boolean(data.session)), () => {})
  }, [])
  return isStaff
}

/** A new tab on a computer; the same tab on a phone, where built-in browsers may block new ones. */
function useNewTab() {
  const [newTab, setNewTab] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setNewTab(window.matchMedia('(pointer: fine)').matches))
    return () => clearTimeout(timer)
  }, [])
  return newTab ? { target: '_blank', rel: 'noopener' } : {}
}

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    // Older and built-in browsers
    const area = document.createElement('textarea')
    area.value = text
    area.readOnly = true
    area.style.cssText = 'position:fixed;top:0;opacity:0;font-size:16px'
    document.body.appendChild(area)
    area.select()
    area.setSelectionRange(0, text.length)
    try {
      return document.execCommand('copy')
    } catch {
      return false
    } finally {
      area.remove()
    }
  }
}

const pageUrl = () => window.location.origin + window.location.pathname

/** The server prepares the file for several seconds, so the button says so. */
export function PdfLink({ quoteId, type, className, style }: {
  quoteId: string; type: 'quote' | 'order'; className?: string; style?: React.CSSProperties
}) {
  const [busy, setBusy] = useState(false)
  const newTab = useNewTab()
  useEffect(() => {
    if (!busy) return
    const reset = () => setBusy(false)
    const timer = setTimeout(reset, 15_000)
    window.addEventListener('pageshow', reset)
    return () => { clearTimeout(timer); window.removeEventListener('pageshow', reset) }
  }, [busy])
  return (
    <a href={`/api/documents/${quoteId}/${type}`} {...newTab} className={className}
      style={{ textDecoration: 'none', ...style }} onClick={() => setBusy(true)}>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
        <polyline points="14 2 14 8 20 8" />
        <polyline points="9 15 12 18 15 15" /><line x1="12" y1="11" x2="12" y2="18" />
      </svg>
      <span aria-live="polite">{busy ? 'מכין PDF…' : 'הורדת PDF'}</span>
    </a>
  )
}

export default function DocumentToolbar({ quoteId, type, phone = '', message, children }: {
  quoteId: string
  type: 'quote' | 'order'
  /** Suggested WhatsApp number */
  phone?: string
  message: (url: string) => string
  /** More buttons for CRM users */
  children?: ReactNode
}) {
  const isStaff = useIsStaff()
  const newTab = useNewTab()
  const [editedPhone, setEditedPhone] = useState<string | null>(null)
  const [showPhone, setShowPhone] = useState(false)
  const [copied, setCopied] = useState<boolean | null>(null)

  const number = editedPhone ?? phone
  const waNumber = number.replace(/\D/g, '').replace(/^0/, '972')

  const copy = async () => {
    setCopied(await copyText(pageUrl()))
    setTimeout(() => setCopied(null), 2500)
  }

  return (
    <div className="send-toolbar no-print">
      {isStaff && (
        <>
          <span className="tb-label">פעולות:</span>
          {!showPhone ? (
            <button type="button" className="tb-btn green" onClick={() => setShowPhone(true)}>ווצאפ</button>
          ) : (
            <>
              <input className="inline-input" type="tel" aria-label="מספר וואטסאפ" placeholder="050-1234567"
                value={number} onChange={e => setEditedPhone(e.target.value)} />
              <a className="tb-btn green" style={{ textDecoration: 'none' }} {...newTab}
                href={`https://wa.me/${waNumber}?text=${encodeURIComponent(message(pageUrl()))}`}>שלח</a>
              <button type="button" className="tb-btn ghost" onClick={() => setShowPhone(false)}>ביטול</button>
            </>
          )}
          {children}
          <button type="button" className="tb-btn blue" onClick={copy}>
            <span aria-live="polite">{copied === null ? 'העתק קישור' : copied ? 'הועתק ✓' : 'לא הועתק'}</span>
          </button>
        </>
      )}
      <PdfLink quoteId={quoteId} type={type} className="tb-btn pink" />
    </div>
  )
}
