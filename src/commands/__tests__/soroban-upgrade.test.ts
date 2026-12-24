import { describe, expect, it } from 'vitest';
import { xdr } from '@stellar/stellar-sdk';
import { diffSpecs } from '../../soroban/spec-diff.js';
import {
  formatUpgradeReport,
  hashWasm,
  isBreakingSpecDiff,
  type UpgradeReport,
} from '../soroban-upgrade.js';

function method(name: string, output: xdr.ScSpecTypeDef): xdr.ScSpecEntry {
  return xdr.ScSpecEntry.scSpecEntryFunctionV0(
    new xdr.ScSpecFunctionV0({ doc: '', name, inputs: [], outputs: [output] }),
  );
}

describe('soroban-upgrade helpers', () => {
  it('hashes WASM bytes deterministically', () => {
    const bytes = Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
    expect(hashWasm(bytes)).toMatch(/^[a-f0-9]{64}$/);
    expect(hashWasm(bytes)).toBe(hashWasm(Buffer.from(bytes)));
    expect(hashWasm(bytes)).not.toBe(hashWasm(Buffer.from('different')));
  });

  it('classifies removed and signature-changed methods as breaking', () => {
    const removed = diffSpecs(
      [method('removed_method', xdr.ScSpecTypeDef.scSpecTypeVoid())],
      [],
    );
    const changed = diffSpecs(
      [method('balance', xdr.ScSpecTypeDef.scSpecTypeI128())],
      [method('balance', xdr.ScSpecTypeDef.scSpecTypeU128())],
    );
    const additive = diffSpecs(
      [method('balance', xdr.ScSpecTypeDef.scSpecTypeI128())],
      [
        method('balance', xdr.ScSpecTypeDef.scSpecTypeI128()),
        method('decimals', xdr.ScSpecTypeDef.scSpecTypeU32()),
      ],
    );
    expect(isBreakingSpecDiff(removed)).toBe(true);
    expect(isBreakingSpecDiff(changed)).toBe(true);
    expect(isBreakingSpecDiff(additive)).toBe(false);
    expect(isBreakingSpecDiff(diffSpecs([], []))).toBe(false);
  });

  it('formats dry-run and completed reports, including optional transaction hashes', () => {
    const base: UpgradeReport = {
      contractId: 'C'.padEnd(56, 'A'),
      network: 'testnet',
      wasmHash: 'a'.repeat(64),
      wasmSize: 128,
      diff: diffSpecs([], [method('initialize', xdr.ScSpecTypeDef.scSpecTypeVoid())]),
      status: 'dry-run',
    };
    const dryRun = formatUpgradeReport(base);
    expect(dryRun).toContain('Dry run complete');
    expect(dryRun).toContain('initialize (added)');
    expect(dryRun).toContain('No ledger changes were submitted');

    const completed = formatUpgradeReport({
      ...base,
      status: 'upgraded',
      uploadTxHash: 'upload-hash',
      upgradeTxHash: 'upgrade-hash',
    });
    expect(completed).toContain('Contract upgrade confirmed');
    expect(completed).toContain('WASM upload transaction: upload-hash');
    expect(completed).toContain('Upgrade transaction: upgrade-hash');
  });
});
