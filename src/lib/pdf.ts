import chromium from '@sparticuz/chromium'
import puppeteer from 'puppeteer-core'

/** On a developer's computer the installed Chrome is used; the packaged Chromium is for the Linux servers. */
const LOCAL_CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

/** The servers have no Hebrew or emoji fonts, so both are loaded into the page. */
const FONT_CSS = 'https://fonts.googleapis.com/css2?family=Heebo:wght@400;500;600;700;800;900&family=Noto+Color+Emoji&display=block'

/** On paper only: a white page, and tighter margins so that an ordinary order fits on one page. */
const PRINT_CSS = `
  * { font-family: Heebo, 'Noto Color Emoji', sans-serif !important; }
  @page { size: A4; margin: 8mm 0 !important; }
  html, body { background: white !important; min-height: 0 !important; }
  @media print { html body .print-only-layout { min-height: 0 !important; padding: 8px 44px !important; } }
`

/** Prints a page of the CRM to PDF, the same as the הדפס / PDF button on it. Resolves once `ready` is on the page. */
export async function pageToPdf(url: string, ready: string): Promise<Uint8Array> {
  const onServer = Boolean(process.env.VERCEL)
  const browser = await puppeteer.launch({
    args: onServer ? await puppeteer.defaultArgs({ args: chromium.args, headless: 'shell' }) : [],
    executablePath: onServer ? await chromium.executablePath() : LOCAL_CHROME,
    headless: onServer ? 'shell' : true,
  })
  try {
    const page = await browser.newPage()
    // The servers run on UTC; the documents show Israel time.
    await page.emulateTimezone('Asia/Jerusalem')
    await page.goto(url, { waitUntil: 'load', timeout: 25_000 })
    await page.waitForSelector(ready, { timeout: 15_000 })
    await page.addStyleTag({ url: FONT_CSS })
    await page.addStyleTag({ content: PRINT_CSS })
    // Wait for the font and pictures, but do not fail the document over a picture that does not load.
    await page.evaluate(async () => {
      const pictures = [...document.images].map(img => img.complete ? null : new Promise(done => { img.onload = img.onerror = done }))
      const fonts = ['400', '600', '700', '800', '900'].map(weight => document.fonts.load(`${weight} 14px Heebo`, 'אב12'))
      const emoji = document.fonts.load("14px 'Noto Color Emoji'", document.body.innerText)
      await Promise.race([Promise.allSettled([...pictures, ...fonts, emoji]), new Promise(done => setTimeout(done, 10_000))])
    })
    return await page.pdf({ format: 'A4', printBackground: true, margin: { top: '8mm', bottom: '8mm' } })
  } finally {
    await browser.close()
  }
}
