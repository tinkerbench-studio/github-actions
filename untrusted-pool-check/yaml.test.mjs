import { describe, it } from 'node:test'

import { expect } from '../lib/expect.mjs'
import { parseYaml } from './yaml.mjs'

/** The parsed value as plain objects, to compare: the parser's mappings have no prototype. */
const parse = text => JSON.parse(JSON.stringify(parseYaml(text)))

describe('parseYaml', () => {
  it('reads block mappings and lists, a list at its key’s indentation included', () => {
    expect(parse('a:\n  b: 1\n  c:\n  - d: 2\n    e:\n      - - f\n        - g\nh:\n')).toEqual({ a: { b: '1', c: [{ d: '2', e: [['f', 'g']] }] }, h: '' })
  })

  it('keeps every scalar a string and reads comments out', () => {
    expect(parse('# top\non: true # yes\nx: a#b\n\n  # between\ny: ${{ vars.X || \'u\' }}\n')).toEqual({ on: 'true', x: 'a#b', y: "${{ vars.X || 'u' }}" })
  })

  it('folds plain and quoted values over lines, and reads escapes', () => {
    expect(parse('a: one\n  two\n\n  three\nb: "x\n  y\\t\\u00e9"\nc: \'it\'\'s\n  here\'\n"d e": 1\n')).toEqual({ a: 'one two\nthree', b: 'x y\té', c: "it's here", 'd e': '1' })
  })

  it('reads block values: literal, folded and their chomping', () => {
    expect(parse('a: |\n  x: 1\n\n  # not a comment\nb: >-\n  one\n  two\n\n  three\nc: |+\n  y\n\nd: |2\n    z\n')).toEqual({
      a: 'x: 1\n\n# not a comment\n',
      b: 'one two\nthree',
      c: 'y\n\n',
      d: '  z\n',
    })
  })

  it('reads flow collections, anchors and aliases, a leading --- and CRLF', () => {
    expect(parse('---\r\non: [push, "a, b"]\r\nx: {y: &n [1,\r\n  2], z: *n, w: }\r\n')).toEqual({ on: ['push', 'a, b'], x: { y: ['1', '2'], z: ['1', '2'], w: '' } })
  })

  it('reads a # after a space other than a space or a tab as part of the value', () => {
    expect(parse('a: b\u00a0# c\n')).toEqual({ a: 'b\u00a0# c' })
  })

  it('gives an anchored empty entry no more than itself', () => {
    expect(parse('- &a\n- x\n- *a\n')).toEqual(['', 'x', ''])
  })

  it('makes __proto__ a key like any other', () => {
    expect(Object.keys(parseYaml('__proto__: 1\n'))).toEqual(['__proto__'])
  })

  it('refuses what it does not read, rather than guess', () => {
    for (const [text, why] of [
      ['a: 1\na: 2\n', 'repeated'],
      ['a:\n  <<: {b: 1}\n', 'merge key'],
      ['a: !!str 1\n', 'cannot start with "!"'],
      ['? a\n: b\n', 'cannot start with "?"'],
      ['%YAML 1.2\n---\na: 1\n', 'directive'],
      ['a: 1\n---\nb: 2\n', 'second document'],
      ['a:\n\tb: 1\n', 'tab'],
      ['a: b: c\n', '": " inside'],
      ['a: "x\n', 'not closed'],
      ['a: [1\n', '"]" expected'],
      ['a: *none\n', 'names no anchor'],
      ['a: &x\n  - &x b\nc: *x\n', 'is repeated'],
      ['a: 1 # \u2028b: 2\n', 'not a newline'],
      ['a: 1 # \u0085b: 2\n', 'not a newline'],
      ['a:\n  b: 1\n c: 2\n', 'bad indentation'],
      ['a: "x" y\n', 'unexpected'],
      [`${'['.repeat(60)}${']'.repeat(60)}\n`, 'nested too deeply'],
    ]) {
      expect(() => parseYaml(text)).toThrow(why)
    }
  })
})
