import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair } from '@stellar/stellar-sdk';

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return {
    ...actual,
    randomBytes: vi.fn((size: number) => Buffer.alloc(size, size)),
  };
});

import { addKey, decryptSecret, rotateKeyPassword } from '../store.js';

describe('keystore password rotation metadata collision', () => {
  let dir: string;
  let keypair: Keypair;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'loom-keystore-rotate-collision-'));
    rmSync(dir, { recursive: true, force: true });
    keypair = Keypair.random();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('fails safely when fresh salt and IV metadata cannot differ from the original', () => {
    addKey('alice', keypair.secret(), 'old passphrase', dir);
    const originalRaw = readFileSync(join(dir, 'alice.json'), 'utf8');

    expect(() => rotateKeyPassword('alice', 'old passphrase', 'new passphrase', dir)).toThrow(
      /Could not generate fresh salt and IV metadata for key "alice"/,
    );
    expect(readFileSync(join(dir, 'alice.json'), 'utf8')).toBe(originalRaw);
    expect(decryptSecret('alice', 'old passphrase', dir)).toBe(keypair.secret());
    expect(readdirSync(dir).filter((file) => file.endsWith('.tmp'))).toEqual([]);
  });
});
