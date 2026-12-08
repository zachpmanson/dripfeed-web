export const MAX_ARTICLE_HTML_LENGTH = 256 * 1024
export const MAX_ARTICLE_URL_LENGTH = 2048

/** Feed links may never address the app (including its protected API). */
export function articleLink(value: string, base?: string): string {
  if (
    !value ||
    value.length > MAX_ARTICLE_URL_LENGTH ||
    (base?.length ?? 0) > MAX_ARTICLE_URL_LENGTH
  )
    return ''
  try {
    const url = new URL(value, base || undefined)
    if (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      !url.username &&
      !url.password &&
      url.origin !== globalThis.location?.origin &&
      url.href.length <= MAX_ARTICLE_URL_LENGTH
    )
      return url.href
  } catch {
    // An empty link is rendered as text.
  }
  return ''
}

const tags = new Set(
  'a abbr b blockquote br caption cite code dd del details div dl dt em figcaption figure h1 h2 h3 h4 h5 h6 hr i kbd li mark ol p pre q s samp small span strong sub summary sup table tbody td tfoot th thead tr u ul var'.split(
    ' ',
  ),
)
const discard = new Set(
  'audio base button embed form iframe input link meta noscript object script select style template textarea video'.split(
    ' ',
  ),
)

/** Use inert parsing and rebuild a prose-only document, not a blacklist of attributes. */
export function sanitizeArticleHtml(html: string, base: string): string {
  const source = document.createElement('template')
  source.innerHTML = html.slice(0, MAX_ARTICLE_HTML_LENGTH)
  const baseUrl = articleLink(base)
  const result = document.createElement('template')
  const omission = '<p>…</p>'
  let truncated = html.length > MAX_ARTICLE_HTML_LENGTH
  let budget = MAX_ARTICLE_HTML_LENGTH - omission.length
  const appendText = (value: string, parent: Node) => {
    let end = 0
    for (const char of value) {
      // Budget the serialized character, not just its source text length.
      const cost =
        char === '&' ? 5 : char === '<' || char === '>' ? 4 : char === '\u00a0' ? 6 : char.length
      if (cost > budget) {
        truncated = true
        break
      }
      end += char.length
      budget -= cost
    }
    if (end) parent.appendChild(document.createTextNode(value.slice(0, end)))
  }
  // Iterative walk: depth in untrusted markup cannot overrun the JS stack.
  const pending: [Node, Node][] = []
  const appendChildren = (from: Node, to: Node) => {
    for (let child = from.lastChild; child; child = child.previousSibling) pending.push([child, to])
  }
  appendChildren(source.content, result.content)
  while (pending.length && budget > 0) {
    const [node, parent] = pending.pop()!
    if (node.nodeType === Node.TEXT_NODE) {
      appendText(node.textContent ?? '', parent)
    } else if (node instanceof HTMLElement && !discard.has(node.localName)) {
      if (node.localName === 'img') {
        const alt = node.getAttribute('alt')
        if (alt) appendText(alt, parent)
      } else if (tags.has(node.localName)) {
        const clean = document.createElement(node.localName)
        const id = node.getAttribute('id') ?? node.getAttribute('name')
        if (id && id.length <= MAX_ARTICLE_URL_LENGTH) clean.id = id
        if (node.localName === 'a') {
          const raw = node.getAttribute('href')
          const href = raw && raw.length <= MAX_ARTICLE_URL_LENGTH ? raw.trim() : ''
          if (href.startsWith('#')) clean.setAttribute('href', href)
          else if (href) {
            const safe = articleLink(href, baseUrl)
            if (safe) {
              clean.setAttribute('href', safe)
              clean.setAttribute('target', '_blank')
              clean.setAttribute('rel', 'noreferrer noopener')
            }
          }
        }
        if (node.localName === 'th' || node.localName === 'td') {
          for (const attr of ['colspan', 'rowspan']) {
            const value = node.getAttribute(attr)
            if (value && /^[1-9]\d{0,2}$/.test(value)) clean.setAttribute(attr, value)
          }
        }
        const tagLength = clean.outerHTML.length
        if (tagLength <= budget) {
          budget -= tagLength
          parent.appendChild(clean)
          appendChildren(node, clean)
        } else {
          truncated = true
          appendChildren(node, parent)
        }
      } else {
        appendChildren(node, parent)
      }
    }
  }
  return result.innerHTML + (truncated || pending.length ? omission : '')
}
