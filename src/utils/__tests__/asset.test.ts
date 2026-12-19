import { describe, it, expect } from 'vitest';
import { Asset, Keypair } from '@stellar/stellar-sdk';
import { formatAssetDisplay, parseCliAsset } from '../asset.js';

const ISSUER_1 = Keypair.random().publicKey();
const ISSUER_2 = Keypair.random().publicKey();
const SECRET_KEY = Keypair.random().secret();
const INVALID_CHECKSUM_ISSUER = `${ISSUER_1.slice(0, -1)}${ISSUER_1.endsWith('A') ? 'B' : 'A'}`;

describe('parseCliAsset', () => {
  describe('native XLM', () => {
    it.each(['XLM', 'xlm', 'Xlm', 'native', 'NATIVE', 'Native', '  xlm  ', '\tnative\n'])(
      'parses "%s" as native XLM',
      (input) => {
        const asset = parseCliAsset(input);
        expect(asset.isNative()).toBe(true);
        expect(asset.equals(Asset.native())).toBe(true);
      },
    );
  });

  describe('issued assets (AlphaNum4 and AlphaNum12)', () => {
    it('parses 1-4 character AlphaNum4 asset codes', () => {
      const single = parseCliAsset(`A:${ISSUER_1}`);
      expect(single.isNative()).toBe(false);
      expect(single.getAssetType()).toBe('credit_alphanum4');
      expect(single.getCode()).toBe('A');
      expect(single.getIssuer()).toBe(ISSUER_1);

      const usdc = parseCliAsset(`USDC:${ISSUER_1}`);
      expect(usdc.isNative()).toBe(false);
      expect(usdc.getAssetType()).toBe('credit_alphanum4');
      expect(usdc.getCode()).toBe('USDC');
      expect(usdc.getIssuer()).toBe(ISSUER_1);
    });

    it('parses 5-12 character AlphaNum12 asset codes', () => {
      const five = parseCliAsset(`TOKEN:${ISSUER_1}`);
      expect(five.isNative()).toBe(false);
      expect(five.getAssetType()).toBe('credit_alphanum12');
      expect(five.getCode()).toBe('TOKEN');
      expect(five.getIssuer()).toBe(ISSUER_1);

      const twelve = parseCliAsset(`LONGASSET123:${ISSUER_1}`);
      expect(twelve.isNative()).toBe(false);
      expect(twelve.getAssetType()).toBe('credit_alphanum12');
      expect(twelve.getCode()).toBe('LONGASSET123');
      expect(twelve.getIssuer()).toBe(ISSUER_1);
    });

    it('treats XLM:G... and native:G... as issued assets (anti-spoofing)', () => {
      const issuedXlm = parseCliAsset(`XLM:${ISSUER_1}`);
      expect(issuedXlm.isNative()).toBe(false);
      expect(issuedXlm.getAssetType()).toBe('credit_alphanum4');
      expect(issuedXlm.getCode()).toBe('XLM');
      expect(issuedXlm.getIssuer()).toBe(ISSUER_1);

      const issuedLowerXlm = parseCliAsset(`xlm:${ISSUER_1}`);
      expect(issuedLowerXlm.isNative()).toBe(false);
      expect(issuedLowerXlm.getCode()).toBe('xlm');
      expect(issuedLowerXlm.getIssuer()).toBe(ISSUER_1);

      const issuedNative = parseCliAsset(`native:${ISSUER_1}`);
      expect(issuedNative.isNative()).toBe(false);
      expect(issuedNative.getAssetType()).toBe('credit_alphanum12');
      expect(issuedNative.getCode()).toBe('native');
      expect(issuedNative.getIssuer()).toBe(ISSUER_1);
    });
  });

  describe('@alias issuer resolution', () => {
    it('resolves @alias from options.aliases', () => {
      const asset = parseCliAsset('USDC:@circle', {
        aliases: { circle: ISSUER_1 },
      });
      expect(asset.isNative()).toBe(false);
      expect(asset.getCode()).toBe('USDC');
      expect(asset.getIssuer()).toBe(ISSUER_1);
    });

    it('resolves @alias from options.resolveAlias callback', () => {
      const asset = parseCliAsset('USDC:@circle', {
        resolveAlias: (name) => (name === 'circle' ? ISSUER_2 : undefined),
      });
      expect(asset.getCode()).toBe('USDC');
      expect(asset.getIssuer()).toBe(ISSUER_2);
    });

    it('prefers resolveAlias over aliases map and falls back when undefined', () => {
      const preferred = parseCliAsset('USDC:@circle', {
        aliases: { circle: ISSUER_1 },
        resolveAlias: (name) => (name === 'circle' ? ISSUER_2 : undefined),
      });
      expect(preferred.getIssuer()).toBe(ISSUER_2);

      const fallback = parseCliAsset('USDC:@circle', {
        aliases: { circle: ISSUER_1 },
        resolveAlias: () => undefined,
      });
      expect(fallback.getIssuer()).toBe(ISSUER_1);
    });

    it('rejects empty, unknown, prototype-key, or invalid-key aliases', () => {
      expect(() => parseCliAsset('USDC:@')).toThrow('Alias name cannot be empty');
      expect(() => parseCliAsset('USDC:@missing')).toThrow('Unknown issuer alias "@missing"');
      expect(() =>
        parseCliAsset('USDC:@toString', {
          aliases: { circle: ISSUER_1 },
        }),
      ).toThrow('Unknown issuer alias "@toString"');
      expect(() =>
        parseCliAsset('USDC:@bad', {
          aliases: { bad: 'NOT_A_PUBLIC_KEY' },
        }),
      ).toThrow('Invalid asset issuer');
    });
  });

  describe('validation errors', () => {
    it('rejects empty or whitespace-only input', () => {
      expect(() => parseCliAsset('')).toThrow('Asset specification cannot be empty');
      expect(() => parseCliAsset('   ')).toThrow('Asset specification cannot be empty');
    });

    it('rejects non-native asset codes without an issuer', () => {
      expect(() => parseCliAsset('USDC')).toThrow('Invalid asset "USDC"');
    });

    it('rejects malformed inputs with multiple colons', () => {
      expect(() => parseCliAsset(`USDC:${ISSUER_1}:extra`)).toThrow('single colon');
    });

    it('rejects asset codes > 12 chars or empty', () => {
      expect(() => parseCliAsset(`:${ISSUER_1}`)).toThrow('Invalid asset code');
      expect(() => parseCliAsset(`THIRTEENCHARS:${ISSUER_1}`)).toThrow('Invalid asset code');
    });

    it('rejects non-alphanumeric asset codes', () => {
      expect(() => parseCliAsset(`US-DC:${ISSUER_1}`)).toThrow('Invalid asset code');
      expect(() => parseCliAsset(`US_DC:${ISSUER_1}`)).toThrow('Invalid asset code');
      expect(() => parseCliAsset(`USD$:${ISSUER_1}`)).toThrow('Invalid asset code');
      expect(() => parseCliAsset(`US DC:${ISSUER_1}`)).toThrow('Invalid asset code');
    });

    it('rejects invalid issuer public keys and bad checksums', () => {
      expect(() => parseCliAsset('USDC:')).toThrow('Invalid asset issuer');
      expect(() => parseCliAsset(`USDC:${INVALID_CHECKSUM_ISSUER}`)).toThrow(
        'Invalid asset issuer',
      );
      expect(() => parseCliAsset(`USDC:${SECRET_KEY}`)).toThrow('Invalid asset issuer');
      expect(() => parseCliAsset('USDC:GNOTVALID')).toThrow('Invalid asset issuer');
    });
  });
});

describe('formatAssetDisplay', () => {
  it('formats native XLM as "XLM"', () => {
    expect(formatAssetDisplay(Asset.native())).toBe('XLM');
    expect(formatAssetDisplay(Asset.native(), { fullIssuer: true })).toBe('XLM');
  });

  it('formats issued assets with truncated issuer by default', () => {
    const asset = new Asset('USDC', ISSUER_1);
    expect(formatAssetDisplay(asset)).toBe(`USDC:${ISSUER_1.slice(0, 4)}...${ISSUER_1.slice(-4)}`);
  });

  it('formats issued assets with full issuer when fullIssuer is true', () => {
    const asset = new Asset('USDC', ISSUER_1);
    expect(formatAssetDisplay(asset, { fullIssuer: true })).toBe(`USDC:${ISSUER_1}`);
  });

  it('formats issued XLM distinctly from native XLM', () => {
    const issuedXlm = new Asset('XLM', ISSUER_1);
    expect(formatAssetDisplay(issuedXlm)).toBe(
      `XLM:${ISSUER_1.slice(0, 4)}...${ISSUER_1.slice(-4)}`,
    );
    expect(formatAssetDisplay(issuedXlm)).not.toBe('XLM');
  });
});
