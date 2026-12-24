import { describe, expect, it } from 'vitest';
import {
  HARDENED_OFFSET,
  MAX_INDEX,
  STELLAR_COIN_TYPE,
  STELLAR_PURPOSE,
  assertValidMnemonic,
  deriveChildKey,
  deriveMasterKey,
  deriveSep5Keypair,
  deriveSep5Node,
  deriveSlip10Path,
  entropyToMnemonic,
  generateMnemonic,
  mnemonicToSeed,
  normalizeBip39Passphrase,
  sep5Path,
  validateMnemonic,
} from '../hd.js';
import { BIP39_ENGLISH_WORDS } from '../bip39-wordlist.js';

const TEST1_MNEMONIC = 'illness spike retreat truth genius clock brain pass fit cave bargain toe';
const TEST1_SEED =
  'e4a5a632e70943ae7f07659df1332160937fad82587216a4c64315a0fb39497e' +
  'e4a01f76ddab4cba68147977f3a147b6ad584c41808e8238a07f6cc4b582f186';
const TEST1_KEYS = [
  {
    publicKey: 'GDRXE2BQUC3AZNPVFSCEZ76NJ3WWL25FYFK6RGZGIEKWE4SOOHSUJUJ6',
    secret: 'SBGWSG6BTNCKCOB3DIFBGCVMUPQFYPA2G4O34RMTB343OYPXU5DJDVMN',
  },
  {
    publicKey: 'GBAW5XGWORWVFE2XTJYDTLDHXTY2Q2MO73HYCGB3XMFMQ562Q2W2GJQX',
    secret: 'SCEPFFWGAG5P2VX5DHIYK3XEMZYLTYWIPWYEKXFHSK25RVMIUNJ7CTIS',
  },
  {
    publicKey: 'GAY5PRAHJ2HIYBYCLZXTHID6SPVELOOYH2LBPH3LD4RUMXUW3DOYTLXW',
    secret: 'SDAILLEZCSA67DUEP3XUPZJ7NYG7KGVRM46XA7K5QWWUIGADUZCZWTJP',
  },
];
const TEST3_MNEMONIC =
  'bench hurt jump file august wise shallow faculty impulse spring exact slush thunder author capable act festival slice deposit sauce coconut afford frown better';
const TEST3_PUBLIC_KEY = 'GC3MMSXBWHL6CPOAVERSJITX7BH76YU252WGLUOM5CJX3E7UCYZBTPJQ';
const TEST4_MNEMONIC =
  'cable spray genius state float twenty onion head street palace net private method loan turn phrase state blanket interest dry amazing dress blast tube';
const TEST4_PASSPHRASE = 'p4ssphr4se';
const TEST4_SEED =
  'd425d39998fb42ce4cf31425f0eaec2f0a68f47655ea030d6d26e70200d8ff8b' +
  'd4326b4bdf562ea8640a1501ae93ccd0fd7992116da5dfa24900e570a742a489';
const TEST4_PUBLIC_KEY_0 = 'GDAHPZ2NSYIIHZXM56Y36SBVTV5QKFIZGYMMBHOU53ETUSWTP62B63EQ';
const TEST5_MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const TEST5_SEED =
  '5eb00bbddcf069084889a8ab9155568165f5c453ccb85e70811aaed6f6da5fc1' +
  '9a5ac40b389cd370d086206dec8aa6c43daea6690f20ad3d8d48b2d2ce9e38e4';
const TEST5_PUBLIC_KEY_0 = 'GB3JDWCQJCWMJ3IILWIGDTQJJC5567PGVEVXSCVPEQOTDN64VJBDQBYX';

describe('SEP-0005 HD derivation', () => {
  it('ships the full BIP-39 English word list with canonical constants', () => {
    expect(BIP39_ENGLISH_WORDS).toHaveLength(2048);
    expect(BIP39_ENGLISH_WORDS[0]).toBe('abandon');
    expect(BIP39_ENGLISH_WORDS[2047]).toBe('zoo');
    expect(HARDENED_OFFSET).toBe(0x80000000);
    expect(MAX_INDEX).toBe(0x7fffffff);
    expect(STELLAR_PURPOSE).toBe(44);
    expect(STELLAR_COIN_TYPE).toBe(148);
  });

  it('derives the official SEP-0005 test vectors for indices 0, 1 and 2', () => {
    expect(mnemonicToSeed(TEST1_MNEMONIC).toString('hex')).toBe(TEST1_SEED);
    for (let index = 0; index < TEST1_KEYS.length; index += 1) {
      const keypair = deriveSep5Keypair(TEST1_MNEMONIC, index);
      expect(keypair.publicKey()).toBe(TEST1_KEYS[index].publicKey);
      expect(keypair.secret()).toBe(TEST1_KEYS[index].secret);
    }
  });

  it('derives 24-word mnemonics and BIP-39 passphrases', () => {
    expect(deriveSep5Keypair(TEST3_MNEMONIC).publicKey()).toBe(TEST3_PUBLIC_KEY);
    expect(mnemonicToSeed(TEST4_MNEMONIC, TEST4_PASSPHRASE).toString('hex')).toBe(TEST4_SEED);
    expect(deriveSep5Keypair(TEST4_MNEMONIC, 0, TEST4_PASSPHRASE).publicKey()).toBe(
      TEST4_PUBLIC_KEY_0,
    );
    expect(mnemonicToSeed(TEST5_MNEMONIC).toString('hex')).toBe(TEST5_SEED);
    expect(deriveSep5Keypair(TEST5_MNEMONIC).publicKey()).toBe(TEST5_PUBLIC_KEY_0);
  });

  it('supports string seeds, direct SLIP-0010 path derivation and normalized passphrases', () => {
    const seed = mnemonicToSeed(TEST1_MNEMONIC);
    const fromBytes = deriveSlip10Path(seed, [44, 148, 0]);
    const fromString = deriveSlip10Path('test seed', [44, 148, 0]);
    expect(fromBytes).toEqual(deriveSep5Node(seed, 0));
    expect(fromString).toEqual(deriveSlip10Path(Buffer.from('test seed', 'utf8'), [44, 148, 0]));
    const master = deriveMasterKey(seed);
    const child = deriveChildKey(master, 0);
    expect(child.privateKey).not.toEqual(master.privateKey);
    expect(child.chainCode).not.toEqual(master.chainCode);
    expect(normalizeBip39Passphrase('caf\u00e9')).toBe('cafe\u0301');
    expect(normalizeBip39Passphrase()).toBe('');
  });

  it('validates checksums, word counts and word-list membership', () => {
    expect(validateMnemonic(TEST1_MNEMONIC)).toBe(true);
    expect(validateMnemonic(TEST1_MNEMONIC.toUpperCase())).toBe(true);
    expect(validateMnemonic(`  ${TEST1_MNEMONIC.replaceAll(' ', '  ')}  `)).toBe(true);
    expect(assertValidMnemonic(TEST1_MNEMONIC)).toHaveLength(12);
    expect(validateMnemonic('')).toBe(false);
    expect(validateMnemonic('abandon abandon abandon')).toBe(false);
    expect(validateMnemonic(42 as unknown as string)).toBe(false);
    expect(() => assertValidMnemonic('')).toThrow(/expected 12 or 24 words, got 0/);
    expect(() =>
      assertValidMnemonic(
        'illness spike retreat truth genius clock brain pass fit cave bargain zoo',
      ),
    ).toThrow(/Invalid mnemonic checksum/);
    expect(() =>
      assertValidMnemonic(
        'illness spike retreat truth genius clock brain pass fit cave bargain notaword',
      ),
    ).toThrow(/not in the BIP-39 English word list/);
  });

  it('rejects malformed passphrases and invalid derivation indices', () => {
    expect(() => normalizeBip39Passphrase(null as unknown as string)).toThrow(
      /Malformed BIP-39 passphrase/,
    );
    expect(() => normalizeBip39Passphrase('bad\tpass')).toThrow(/control characters/);
    expect(() => normalizeBip39Passphrase('bad\u007fpass')).toThrow(/control characters/);
    expect(() => mnemonicToSeed(TEST1_MNEMONIC, 'line\nbreak')).toThrow(/Malformed BIP-39/);
    expect(() => deriveSep5Keypair(TEST1_MNEMONIC, -1)).toThrow(/Invalid derivation index/);
    expect(() => deriveSep5Keypair(TEST1_MNEMONIC, MAX_INDEX + 1)).toThrow(
      /Invalid derivation index/,
    );
    expect(() => deriveSep5Keypair(TEST1_MNEMONIC, 1.5)).toThrow(/Invalid derivation index/);
    expect(() => deriveSep5Node(TEST1_SEED, -1)).toThrow(/Invalid derivation index/);
    expect(() => deriveChildKey(deriveMasterKey(TEST1_SEED), -1)).toThrow(
      /Invalid derivation index/,
    );
    expect(() => sep5Path(-1)).toThrow(/Invalid derivation index/);
    expect(() => sep5Path(MAX_INDEX + 1)).toThrow(/Invalid derivation index/);
  });

  it('encodes entropy into 12- and 24-word BIP-39 mnemonics', () => {
    expect(entropyToMnemonic(Buffer.alloc(16))).toBe(TEST5_MNEMONIC);
    const twentyFour = entropyToMnemonic(Buffer.alloc(32));
    expect(twentyFour.split(' ')).toHaveLength(24);
    expect(twentyFour).toBe(`${Array.from({ length: 23 }, () => 'abandon').join(' ')} art`);
    expect(validateMnemonic(twentyFour)).toBe(true);
    expect(() => entropyToMnemonic(Buffer.alloc(15))).toThrow(/Invalid entropy length/);
    expect(() => entropyToMnemonic(Buffer.alloc(0))).toThrow(/Invalid entropy length/);
  });

  it('generates checksum-valid random mnemonics from fresh entropy', () => {
    const fixed = Buffer.alloc(16, 0xff);
    expect(generateMnemonic(12, () => fixed)).toBe(entropyToMnemonic(fixed));
    expect(generateMnemonic(24, () => Buffer.alloc(32, 0x01))).toBe(
      entropyToMnemonic(Buffer.alloc(32, 0x01)),
    );
    const twelve = generateMnemonic(12);
    expect(twelve.split(' ')).toHaveLength(12);
    expect(validateMnemonic(twelve)).toBe(true);
    const twentyFour = generateMnemonic(24);
    expect(twentyFour.split(' ')).toHaveLength(24);
    expect(validateMnemonic(twentyFour)).toBe(true);
    expect(() => generateMnemonic(15 as unknown as 12)).toThrow(/Invalid mnemonic word count/);
    expect(() => generateMnemonic(12, () => Buffer.alloc(15))).toThrow(
      /unexpected number of bytes/,
    );
  });

  it('formats canonical SEP-0005 derivation paths', () => {
    expect(sep5Path(0)).toBe("m/44'/148'/0'");
    expect(sep5Path(1)).toBe("m/44'/148'/1'");
    expect(sep5Path(2)).toBe("m/44'/148'/2'");
  });
});
