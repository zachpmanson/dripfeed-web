import { describe, expect, it } from 'vitest'
import { parsePositiveSafeInteger, parseUrlState, urlForState } from './urlState'

const invalidIds = [
  null,
  '',
  ' ',
  'NaN',
  'Infinity',
  '-Infinity',
  'nope',
  '0',
  '-0',
  '-1',
  '1.5',
  '0.5',
  '9007199254740992',
  '9007199254740993',
  '1e100',
]

describe('parsePositiveSafeInteger', () => {
  it.each(invalidIds)('rejects %j', (value) => {
    expect(parsePositiveSafeInteger(value)).toBeNull()
  })

  it.each([
    ['1', 1],
    ['42', 42],
    ['9007199254740991', Number.MAX_SAFE_INTEGER],
    ['001', 1],
    ['1e2', 100],
    [' 2 ', 2],
  ])('accepts %s as %s', (value, expected) => {
    expect(parsePositiveSafeInteger(String(value))).toBe(expected)
  })
})

describe('parseUrlState', () => {
  it.each([
    ['feed', '?view=feed&nativeItem=7'],
    ['folder', '?view=folder&nativeScope=9007199254740992&nativeItem=7'],
  ])('falls back from an invalid %s scope without losing the item', (_kind, search) => {
    expect(parseUrlState(search)).toEqual({ view: { kind: 'all' }, selectedId: 7 })
  })

  it.each([null, '1.5'])('item %j falls back to null without changing the view', (id) => {
    const params = new URLSearchParams({ view: 'feed', nativeScope: '8' })
    if (id !== null) params.set('nativeItem', id)
    expect(parseUrlState(params.toString())).toEqual({
      view: { kind: 'feed', id: 8 },
      selectedId: null,
    })
  })

  it.each(['all', 'allUnread', 'starred', 'feed', 'folder'])('accepts view %s', (kind) => {
    expect(
      parseUrlState(`?view=${kind}&nativeScope=9007199254740991&nativeItem=9007199254740991`),
    ).toEqual({
      view: kind === 'feed' || kind === 'folder' ? { kind, id: Number.MAX_SAFE_INTEGER } : { kind },
      selectedId: Number.MAX_SAFE_INTEGER,
    })
  })

  it.each(['', '?view=unknown&nativeScope=1', '?nativeScope=1'])(
    'defaults %s to all items',
    (search) => {
      expect(parseUrlState(search)).toEqual({ view: { kind: 'all' }, selectedId: null })
    },
  )
})

describe('canonical URL', () => {
  it.each([
    ['?view=feed&nativeScope=001&nativeItem=2e1', '?view=feed&nativeScope=1&nativeItem=20'],
    ['?view=all&nativeScope=1&nativeItem=', '?view=all'],
  ])('canonicalizes %s and is stable', (search, expected) => {
    const canonical = urlForState(`https://reader.test/reader${search}`, parseUrlState(search))
    expect(canonical).toBe(`/reader${expected}`)
    expect(urlForState(`https://reader.test${canonical}`, parseUrlState(expected))).toBe(canonical)
  })

  it('preserves unrelated repeated query parameters and the fragment', () => {
    const url =
      'https://reader.test/reader?tag=a&view=feed&nativeScope=Infinity&tag=b&nativeItem=-1#article'
    expect(urlForState(url, parseUrlState(new URL(url).search))).toBe(
      '/reader?tag=a&view=all&tag=b#article',
    )
  })

  it('collapses duplicate navigation parameters', () => {
    const search = '?view=feed&view=folder&nativeScope=1&nativeScope=2&nativeItem=3&nativeItem=4'
    expect(urlForState(`https://reader.test/${search}`, parseUrlState(search))).toBe(
      '/?view=feed&nativeScope=1&nativeItem=3',
    )
  })
})

it('never interprets legacy Nextcloud IDs as native scope or article IDs', () => {
  const search = '?view=feed&id=42&item=99&keep=yes'
  const state = parseUrlState(search)
  expect(state).toEqual({ view: { kind: 'all' }, selectedId: null })
  expect(urlForState(`https://reader.test/${search}`, state)).toBe('/?view=all&keep=yes')
})
