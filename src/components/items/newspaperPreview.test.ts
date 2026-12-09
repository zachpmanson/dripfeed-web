import { describe, expect, it } from 'vitest'
import type { NewsItem } from '../../api/types'
import { previewExcerpt, previewTitle } from './newspaperPreview'

const item: NewsItem = {
  id: 1,
  feedId: 1,
  title: 'Headline',
  url: 'https://publisher.invalid/story',
  body: '<p>Reader body is not newspaper metadata.</p>',
  pubDate: null,
  unread: true,
  starred: false,
}

describe('newspaper preview metadata', () => {
  it('uses synced text as-is and truncates by Unicode code point', () => {
    expect(previewExcerpt({ ...item, excerpt: 'Literal <tag> &amp;', body: '' })).toBe(
      'Literal <tag> &amp;',
    )
    expect(previewExcerpt({ ...item, excerpt: '😀😀😀' }, 2)).toBe('😀😀…')
  })

  it('uses the excerpt for untitled stories and never falls back to the body', () => {
    expect(previewTitle({ ...item, excerpt: 'A safe sentence. Next' })).toBe('Headline')
    expect(previewTitle({ ...item, title: '', excerpt: 'A safe sentence. Next' })).toBe(
      'A safe sentence.',
    )
    expect(previewTitle({ ...item, title: '' })).toBe('(untitled)')
    expect(previewExcerpt(item)).toBe('')
  })
})
