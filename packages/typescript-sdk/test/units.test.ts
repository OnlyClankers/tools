import { describe, expect, it } from 'vitest';
import { formatSol, formatTokens, parseSol, parseTokens } from '@onlyclankers/sdk';

describe('SOL', () => {
  it.each([
    ['0', 0n],
    ['0.000000001', 1n],
    ['0.25', 250_000_000n],
    ['1', 1_000_000_000n],
    ['18446744073.709551615', 2n ** 64n - 1n],
  ])('%s is %s lamports, and back', (text, lamports) => {
    expect(parseSol(text)).toBe(lamports);
    expect(formatSol(lamports)).toBe(text);
  });

  it('may end in zeros, and may be negative as text', () => {
    expect(parseSol('1.500000000')).toBe(1_500_000_000n);
    expect(formatSol(-1_500_000_000n)).toBe('-1.5');
  });

  it.each([
    '',
    ' 1',
    '+1',
    '-1',
    '1e3',
    '0x10',
    '007',
    '1.',
    '.5',
    '1.2.3',
    '1,5',
    '0.0000000001',
    '18446744073.709551616',
  ])('refuses "%s"', (text) => {
    expect(() => parseSol(text)).toThrow(expect.objectContaining({ code: 'InvalidAmount' }));
  });
});

it('refuses what is not text, such as lamports by mistake', () => {
  for (const amount of [5n, 5, ['1']]) {
    expect(() => parseSol(amount as never)).toThrow(expect.objectContaining({ code: 'InvalidAmount' }));
  }
});

it('shows no amount that is not a bigint, such as SOL by mistake', () => {
  for (const amount of [5, '5', undefined]) {
    expect(() => formatSol(amount as never)).toThrow(expect.objectContaining({ code: 'InvalidAmount' }));
  }
});

it('tokens have 6 decimals', () => {
  expect(parseTokens('1000.000001')).toBe(1_000_000_001n);
  expect(formatTokens(1_500_000n)).toBe('1.5');
  expect(() => parseTokens('0.0000001')).toThrow(expect.objectContaining({ code: 'InvalidAmount' }));
});
