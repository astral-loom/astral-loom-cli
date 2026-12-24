import { describe, it, expect } from 'vitest';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import {
  runVanitySearch,
  searchBatch,
  VANITY_BATCH_SIZE,
  type VanityWorkerMessage,
} from '../vanity-worker.js';

describe('vanity worker', () => {
  it('produces keypairs that the Stellar SDK accepts', () => {
    for (let i = 0; i < 25; i++) {
      const result = searchBatch('G', '', 1);
      if (result.type !== 'match') throw new Error('every key starts with G');
      expect(StrKey.isValidEd25519PublicKey(result.publicKey)).toBe(true);
      expect(Keypair.fromSecret(result.secretKey).publicKey()).toBe(result.publicKey);
    }
  });

  it('stops at the first match and reports it last', () => {
    const messages: VanityWorkerMessage[] = [];
    runVanitySearch({ prefix: 'GA', suffix: 'M' }, (m) => messages.push(m));
    const last = messages.at(-1);
    expect(last?.type).toBe('match');
    expect(last).toHaveProperty('publicKey', expect.stringMatching(/^GA.*M$/));
  });

  it('respects the attempt budget', () => {
    const messages: VanityWorkerMessage[] = [];
    const maxAttempts = VANITY_BATCH_SIZE + 3;
    runVanitySearch({ prefix: '', suffix: 'LOOMLOOMLOOM', maxAttempts }, (m) => messages.push(m));
    expect(messages).toEqual([
      { type: 'progress', attempts: VANITY_BATCH_SIZE },
      { type: 'progress', attempts: 3 },
      { type: 'exhausted', attempts: 0 },
    ]);
  });
});
