// @vitest-environment jsdom
import { expect, it } from 'vitest'
import {
  articleLink,
  articleRasterSources,
  MAX_ARTICLE_HTML_LENGTH,
  MAX_ARTICLE_URL_LENGTH,
  sanitizeArticleHtml,
} from './articleHtml'

const base = 'https://fixture.invalid/articles/current'

it('caps the input and escaped output while preserving a readable prefix', () => {
  const oversized = `<p>Beginning ${'ordinary prose '.repeat(MAX_ARTICLE_HTML_LENGTH)}</p><p>Too far away</p>`
  const trimmed = sanitizeArticleHtml(oversized, base)
  expect(trimmed.length).toBeLessThanOrEqual(MAX_ARTICLE_HTML_LENGTH)
  expect(trimmed).toMatch(/^<p>Beginning ordinary prose /)
  expect(trimmed).not.toContain('Too far away')
  expect(trimmed).toMatch(/<\/p><p>…<\/p>$/)

  const caption = 'a & b '.repeat(Math.floor(MAX_ARTICLE_HTML_LENGTH / 8))
  const escaped = sanitizeArticleHtml(`<p><img alt="${caption}"></p>`, base)
  expect(escaped.length).toBeLessThanOrEqual(MAX_ARTICLE_HTML_LENGTH)
  expect(escaped).toMatch(/^<p>a &amp; b /)
  expect(escaped).toMatch(/<\/p><p>…<\/p>$/)
})

it('checks raw and resolved URL lengths and keeps labels of omitted links', () => {
  const rawLong = '/' + 'a'.repeat(MAX_ARTICLE_URL_LENGTH)
  const resolvedLong = 'b'.repeat(MAX_ARTICLE_URL_LENGTH)
  const encodedLong = '/' + 'é'.repeat(Math.ceil(MAX_ARTICLE_URL_LENGTH / 2))
  const fragmentLong = '#' + 'c'.repeat(MAX_ARTICLE_URL_LENGTH)
  expect(articleLink(rawLong, base)).toBe('')
  expect(articleLink(resolvedLong, base)).toBe('')
  expect(articleLink(encodedLong, base)).toBe('')
  const exact = base.padEnd(MAX_ARTICLE_URL_LENGTH, 'x')
  expect(articleLink(exact)).toBe(exact)
  expect(articleLink(exact + 'x')).toBe('')

  const html = sanitizeArticleHtml(
    `<a href="${rawLong}">Long path</a><a href="${resolvedLong}">Long relative path</a>` +
      `<a href="${encodedLong}">Long encoded path</a><a href="${fragmentLong}">Long footnote</a>` +
      '<a href="next">Valid link</a><a href="#note">Valid footnote</a>',
    base,
  )
  const parsed = new DOMParser().parseFromString(html, 'text/html')
  expect(
    [...parsed.querySelectorAll('a')].map((a) => [a.textContent, a.getAttribute('href')]),
  ).toEqual([
    ['Long path', null],
    ['Long relative path', null],
    ['Long encoded path', null],
    ['Long footnote', null],
    ['Valid link', 'https://fixture.invalid/articles/next'],
    ['Valid footnote', '#note'],
  ])
})

it('renders only typed raster slots once, not publisher sources or input data URLs', () => {
  const data =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lXcAAAAASUVORK5CYII='
  const rasters = articleRasterSources([{ mime: 'image/png', data }])
  const input = `<img src="https://fixture.invalid/remote" alt="No slot">
    <img src="data:image/png;base64,${data}" data-dripfeed-image="0" alt="Generated &quot;raster&quot;" title="Ignore this">
    <img srcset="https://fixture.invalid/large" data-dripfeed-image="0" alt="Duplicate">
    <img data-dripfeed-image="1" alt="Missing"><svg><image href="https://fixture.invalid/svg"></svg>`
  const inert = document.createElement('template')
  inert.innerHTML = sanitizeArticleHtml(input, base, rasters)
  expect(
    [...inert.content.querySelectorAll('img')].map((image) => [image.src, image.alt, image.title]),
  ).toEqual([[`data:image/png;base64,${data}`, 'Generated "raster"', 'Generated "raster"']])
  for (const text of ['No slot', 'Duplicate', 'Missing'])
    expect(inert.content.textContent).toContain(text)
  expect(inert.content.querySelector('svg, [srcset], [data-dripfeed-image]')).toBeNull()
  expect(sanitizeArticleHtml(input, base)).not.toContain('<img')
  expect(articleRasterSources([{ mime: 'image/svg+xml', data }])).toEqual([])
  expect(articleRasterSources([{ mime: 'image/jpeg', data }])).toEqual([])
  expect(articleRasterSources([{ mime: 'image/png', data: `${data}"` }])).toEqual([])
  const cap = 'iVBORw0KGgo'.padEnd(256 * 1024, 'A')
  expect(articleRasterSources(Array(3).fill({ mime: 'image/png', data: cap }))).toEqual([])
})
