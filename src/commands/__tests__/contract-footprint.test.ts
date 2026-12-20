import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  Account,
  Address,
  Contract,
  Keypair,
  Networks,
  SorobanDataBuilder,
  StrKey,
  TransactionBuilder,
  rpc,
  xdr,
} from '@stellar/stellar-sdk';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  rpcUrl: '',
  simulateMock: vi.fn(),
}));

vi.mock('../config.js', () => ({
  readConfig: () => state.config,
}));

vi.mock('@stellar/stellar-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stellar/stellar-sdk')>();
  return {
    ...actual,
    rpc: {
      ...actual.rpc,
      Server: class MockRpcServer {
        constructor(url: string) {
          state.rpcUrl = url;
        }
        simulateTransaction(tx: unknown) {
          return state.simulateMock(tx);
        }
      },
    },
  };
});

import { contractFootprintCommand } from '../contract-footprint.js';
import {
  DEFAULT_FOOTPRINT_LIMITS,
  analyzeFootprint,
  classifyLedgerKey,
  extractFootprintFromXdr,
  formatFootprintReport,
} from '../../handlers/contract-footprint.js';

const contractId = StrKey.encodeContract(Buffer.alloc(32, 1));
const contractAddress = new Address(contractId).toScAddress();
const accountId = xdr.PublicKey.publicKeyTypeEd25519(Buffer.alloc(32, 3));

const accountKey = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId }));
const trustlineKey = xdr.LedgerKey.trustline(
  new xdr.LedgerKeyTrustLine({ accountId, asset: xdr.TrustLineAsset.assetTypeNative() }),
);
const codeKey = xdr.LedgerKey.contractCode(
  new xdr.LedgerKeyContractCode({ hash: Buffer.alloc(32, 9) }),
);
const instanceKey = xdr.LedgerKey.contractData(
  new xdr.LedgerKeyContractData({
    contract: contractAddress,
    key: xdr.ScVal.scvLedgerKeyContractInstance(),
    durability: xdr.ContractDataDurability.persistent,
  }),
);
const persistentKey = xdr.LedgerKey.contractData(
  new xdr.LedgerKeyContractData({
    contract: contractAddress,
    key: xdr.ScVal.scvSymbol('balance'),
    durability: xdr.ContractDataDurability.persistent,
  }),
);
const temporaryKey = xdr.LedgerKey.contractData(
  new xdr.LedgerKeyContractData({
    contract: contractAddress,
    key: xdr.ScVal.scvSymbol('nonce'),
    durability: xdr.ContractDataDurability.temporary,
  }),
);
const offerKey = xdr.LedgerKey.offer(
  new xdr.LedgerKeyOffer({
    sellerId: xdr.PublicKey.publicKeyTypeEd25519(Buffer.alloc(32, 4)),
    offerId: 7n,
  }),
);
const oversizedKey = xdr.LedgerKey.contractData(
  new xdr.LedgerKeyContractData({
    contract: contractAddress,
    key: xdr.ScVal.scvBytes(Buffer.alloc(600, 1)),
    durability: xdr.ContractDataDurability.persistent,
  }),
);

function makeFootprint(readOnly: xdr.LedgerKey[], readWrite: xdr.LedgerKey[]): xdr.LedgerFootprint {
  return new xdr.LedgerFootprint({ readOnly, readWrite });
}

function makeTransactionData(footprint: xdr.LedgerFootprint): xdr.SorobanTransactionData {
  return new xdr.SorobanTransactionData({
    ext: xdr.SorobanTransactionDataExt.v0(),
    resources: new xdr.SorobanResources({
      footprint,
      instructions: 12345,
      diskReadBytes: 2000,
      writeBytes: 3000,
    }),
    resourceFee: 999n,
  });
}

function makeAssembledEnvelopeXdr(footprint: xdr.LedgerFootprint): string {
  const source = Keypair.random();
  const tx = new TransactionBuilder(new Account(source.publicKey(), '0'), {
    fee: '100',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(new Contract(contractId).call('ping'))
    .setTimeout(30)
    .build();
  const assembled = rpc
    .assembleTransaction(tx, {
      transactionData: makeTransactionData(footprint).toXDR('base64'),
      minResourceFee: '999',
      results: [{ auth: [], xdr: xdr.ScVal.scvVoid().toXDR('base64') }],
      latestLedger: 100,
      events: [],
    } as never)
    .build();
  return assembled.toEnvelope().toXDR('base64');
}

describe('contract footprint-analyze command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    state.config = {};
    state.rpcUrl = '';
    process.exitCode = undefined;
    // Commander keeps option values on the singleton command between parses.
    for (const name of [
      'xdr',
      'rpcUrl',
      'json',
      'maxReadEntries',
      'maxWriteEntries',
      'maxKeyBytes',
      'warnRatio',
    ]) {
      contractFootprintCommand.setOptionValue(name, undefined);
    }
    contractFootprintCommand.setOptionValue('network', 'testnet');
    contractFootprintCommand.setOptionValueWithSource('network', 'testnet', 'default');
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  describe('classifyLedgerKey', () => {
    it('classifies every reported category plus Other', () => {
      expect(classifyLedgerKey(codeKey)).toBe('ContractCode');
      expect(classifyLedgerKey(instanceKey)).toBe('ContractData(Instance)');
      expect(classifyLedgerKey(persistentKey)).toBe('ContractData(Persistent)');
      expect(classifyLedgerKey(temporaryKey)).toBe('ContractData(Temporary)');
      expect(classifyLedgerKey(accountKey)).toBe('Account');
      expect(classifyLedgerKey(trustlineKey)).toBe('Trustline');
      expect(classifyLedgerKey(offerKey)).toBe('Other');
    });
  });

  describe('analyzeFootprint', () => {
    it('breaks down counts and serialized bytes by access and type', () => {
      const report = analyzeFootprint(
        makeFootprint(
          [codeKey, instanceKey, accountKey],
          [persistentKey, temporaryKey, trustlineKey, offerKey],
        ),
      );
      expect(report.readOnly.count).toBe(3);
      expect(report.readWrite.count).toBe(4);
      expect(report.total.count).toBe(7);
      expect(report.readOnly.byType['ContractCode']).toEqual({
        count: 1,
        bytes: codeKey.toXDR().length,
      });
      expect(report.readOnly.byType['ContractData(Instance)'].count).toBe(1);
      expect(report.readOnly.byType['Account'].count).toBe(1);
      expect(report.readWrite.byType['ContractData(Persistent)'].count).toBe(1);
      expect(report.readWrite.byType['ContractData(Temporary)'].count).toBe(1);
      expect(report.readWrite.byType['Trustline'].count).toBe(1);
      expect(report.readWrite.byType['Other'].count).toBe(1);
      expect(report.total.bytes).toBe(report.readOnly.bytes + report.readWrite.bytes);
      expect(report.oversized).toEqual([]);
      expect(report.redundant).toEqual([]);
      expect(report.warnings).toEqual([]);
      expect(report.limits).toEqual(DEFAULT_FOOTPRINT_LIMITS);
    });

    it('handles an empty footprint', () => {
      const report = analyzeFootprint(makeFootprint([], []));
      expect(report.total).toMatchObject({ count: 0, bytes: 0 });
      expect(report.warnings).toEqual([]);
    });

    it('flags oversized keys and redundant duplicates across both lists', () => {
      const report = analyzeFootprint(
        makeFootprint([accountKey, accountKey, oversizedKey], [accountKey, persistentKey]),
      );
      expect(report.oversized).toHaveLength(1);
      expect(report.oversized[0]).toMatchObject({
        access: 'readOnly',
        category: 'ContractData(Persistent)',
        bytes: oversizedKey.toXDR().length,
      });
      expect(report.redundant).toHaveLength(1);
      expect(report.redundant[0]).toMatchObject({
        category: 'Account',
        occurrences: 3,
        locations: 'readOnly x2, readWrite x1',
      });
      expect(report.warnings.some((w) => w.includes('oversized'))).toBe(true);
      expect(report.warnings.some((w) => w.includes('redundant'))).toBe(true);
    });

    it('warns when approaching and when meeting/exceeding ceilings', () => {
      const limits = { maxReadEntries: 10, maxWriteEntries: 5, maxKeyBytes: 512, warnRatio: 0.8 };
      const approaching = analyzeFootprint(
        makeFootprint([codeKey, instanceKey, accountKey, trustlineKey], [persistentKey]),
        limits,
      );
      // 5 total < 8 (80% of 10): no warning yet.
      expect(approaching.warnings).toEqual([]);

      const near = analyzeFootprint(
        makeFootprint(
          [codeKey, instanceKey, accountKey, trustlineKey, offerKey],
          [persistentKey, temporaryKey, oversizedKey],
        ),
        { ...limits, maxKeyBytes: 100000 },
      );
      expect(near.warnings.some((w) => w.includes('approaching the ceiling'))).toBe(true);

      const over = analyzeFootprint(
        makeFootprint(
          [codeKey, instanceKey, accountKey, trustlineKey, offerKey],
          [persistentKey, temporaryKey, accountKey, trustlineKey, offerKey, codeKey],
        ),
        { ...limits, maxKeyBytes: 100000 },
      );
      expect(over.warnings.some((w) => w.includes('read entries'))).toBe(true);
      expect(over.warnings.some((w) => w.includes('write entries'))).toBe(true);
      expect(over.warnings.filter((w) => w.includes('meets or exceeds'))).toHaveLength(2);
    });
  });

  describe('extractFootprintFromXdr', () => {
    const footprint = makeFootprint([codeKey, accountKey], [persistentKey]);

    it('accepts SorobanTransactionData XDR with resources', () => {
      const extracted = extractFootprintFromXdr(makeTransactionData(footprint).toXDR('base64'));
      expect(extracted.footprint.readOnly).toHaveLength(2);
      expect(extracted.footprint.readWrite).toHaveLength(1);
      expect(extracted.resources).toEqual({
        instructions: 12345,
        diskReadBytes: 2000,
        writeBytes: 3000,
        resourceFee: '999',
      });
    });

    it('accepts an assembled transaction envelope', () => {
      const extracted = extractFootprintFromXdr(makeAssembledEnvelopeXdr(footprint));
      expect(extracted.footprint.readOnly).toHaveLength(2);
      expect(extracted.resources?.resourceFee).toBe('999');
    });

    it('accepts a fee-bump envelope wrapping an assembled transaction', () => {
      const inner = xdr.TransactionEnvelope.fromXDR(makeAssembledEnvelopeXdr(footprint), 'base64');
      const feePayer = Keypair.random();
      const feeBump = TransactionBuilder.buildFeeBumpTransaction(
        feePayer,
        '2000',
        // Rebuild a Transaction object from the assembled envelope.
        TransactionBuilder.fromXDR(inner.toXDR('base64'), Networks.TESTNET) as never,
        Networks.TESTNET,
      );
      const extracted = extractFootprintFromXdr(feeBump.toEnvelope().toXDR('base64'));
      expect(extracted.footprint.readWrite).toHaveLength(1);
    });

    it('accepts a bare LedgerFootprint without resources', () => {
      const extracted = extractFootprintFromXdr(footprint.toXDR('base64'));
      expect(extracted.footprint.readOnly).toHaveLength(2);
      expect(extracted.resources).toBeUndefined();
    });

    it('rejects envelopes without Soroban data, short input, and garbage', () => {
      const source = Keypair.random();
      const plainTx = new TransactionBuilder(new Account(source.publicKey(), '0'), {
        fee: '100',
        networkPassphrase: Networks.TESTNET,
      })
        .addOperation(new Contract(contractId).call('ping'))
        .setTimeout(30)
        .build();
      expect(() => extractFootprintFromXdr(plainTx.toEnvelope().toXDR('base64'))).toThrow(
        /no Soroban transaction data/,
      );
      expect(() => extractFootprintFromXdr('AA==')).toThrow(/too short/);
      expect(() => extractFootprintFromXdr('not-valid-xdr!!!')).toThrow();
    });
  });

  describe('formatFootprintReport', () => {
    it('renders sections, resources, flags, and warnings', () => {
      const analysis = analyzeFootprint(
        makeFootprint([accountKey, accountKey, oversizedKey], [persistentKey]),
      );
      const text = formatFootprintReport({
        source: 'simulation',
        contractId,
        method: 'swap',
        network: 'testnet',
        ...analysis,
        resources: {
          instructions: 1,
          diskReadBytes: 2,
          writeBytes: 3,
          resourceFee: '4',
        },
      });
      expect(text).toContain(`Footprint analysis for simulation of ${contractId}.swap (testnet)`);
      expect(text).toContain('Read-only: 3 key(s)');
      expect(text).toContain('ContractData(Persistent): 1 key(s)');
      expect(text).toContain('Resources: 1 instruction(s)');
      expect(text).toContain('Oversized ContractData(Persistent) key in readOnly');
      expect(text).toContain('Redundant Account key');
      expect(text).toContain('⚠️');
    });

    it('renders the offline header and the no-warnings line', () => {
      const text = formatFootprintReport({
        source: 'xdr',
        ...analyzeFootprint(makeFootprint([codeKey], [])),
      });
      expect(text).toContain('Footprint analysis for offline XDR');
      expect(text).toContain('✅ No footprint threshold warnings.');
      expect(text).not.toContain('Resources:');
    });
  });

  describe('CLI action', () => {
    const footprint = makeFootprint([codeKey, instanceKey], [persistentKey]);

    it('analyzes a live simulation and prints the report', async () => {
      state.simulateMock.mockResolvedValueOnce({
        transactionData: new SorobanDataBuilder(makeTransactionData(footprint).toXDR('base64')),
        minResourceFee: '999',
      });
      await contractFootprintCommand.parseAsync([contractId, 'swap', 'u32:1'], { from: 'user' });
      expect(state.rpcUrl).toBe('https://soroban-testnet.stellar.org');
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringContaining(`simulation of ${contractId}.swap (testnet)`),
      );
      expect(process.exitCode).toBeUndefined();
    });

    it('supports --json, saved config network, and custom rpc url', async () => {
      state.config = { network: 'mainnet', rpcUrl: 'https://saved.rpc.example' };
      state.simulateMock.mockResolvedValueOnce({
        transactionData: new SorobanDataBuilder(makeTransactionData(footprint).toXDR('base64')),
        minResourceFee: '999',
      });
      await contractFootprintCommand.parseAsync([contractId, 'swap', '--json'], { from: 'user' });
      expect(state.rpcUrl).toBe('https://saved.rpc.example');
      const parsed = JSON.parse(logSpy.mock.calls[0][0] as string) as {
        source: string;
        network: string;
        total: { count: number };
        resources: { resourceFee: string };
      };
      expect(parsed.source).toBe('simulation');
      expect(parsed.network).toBe('mainnet');
      expect(parsed.total.count).toBe(3);
      expect(parsed.resources.resourceFee).toBe('999');

      state.config = {};
      state.simulateMock.mockResolvedValueOnce({
        transactionData: new SorobanDataBuilder(makeTransactionData(footprint).toXDR('base64')),
        minResourceFee: '999',
      });
      await contractFootprintCommand.parseAsync(
        [contractId, 'swap', '--rpc-url', 'https://custom.rpc.example', '-n', 'futurenet'],
        { from: 'user' },
      );
      expect(state.rpcUrl).toBe('https://custom.rpc.example');
      expect(logSpy).toHaveBeenLastCalledWith(expect.stringContaining('(futurenet)'));
    });

    it('reports simulation errors, incomplete simulations, and restore-required', async () => {
      state.simulateMock.mockResolvedValueOnce({ error: 'HostError: boom' });
      await contractFootprintCommand.parseAsync([contractId, 'swap'], { from: 'user' });
      expect(errorSpy).toHaveBeenCalledWith('❌ Simulation Error:', 'HostError: boom');
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      state.simulateMock.mockResolvedValueOnce({ latestLedger: 1 });
      await contractFootprintCommand.parseAsync([contractId, 'swap'], { from: 'user' });
      expect(errorSpy).toHaveBeenCalledWith('❌ Simulation failed or incomplete');
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      const data = makeTransactionData(footprint);
      state.simulateMock.mockResolvedValueOnce({
        transactionData: new SorobanDataBuilder(data.toXDR('base64')),
        minResourceFee: '999',
        restorePreamble: {
          minResourceFee: '500',
          transactionData: new SorobanDataBuilder(data.toXDR('base64')),
        },
      });
      await contractFootprintCommand.parseAsync([contractId, 'swap'], { from: 'user' });
      expect(logSpy).toHaveBeenLastCalledWith(
        expect.stringContaining('requires state restoration'),
      );
      expect(process.exitCode).toBe(1);
    });

    it('analyzes offline --xdr without any RPC call', async () => {
      await contractFootprintCommand.parseAsync(
        ['--xdr', makeTransactionData(footprint).toXDR('base64')],
        { from: 'user' },
      );
      expect(state.simulateMock).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringContaining('Footprint analysis for offline XDR'),
      );
      expect(process.exitCode).toBeUndefined();
    });

    it('applies CLI threshold overrides', async () => {
      await contractFootprintCommand.parseAsync(
        [
          '--xdr',
          footprint.toXDR('base64'),
          '--max-read-entries',
          '3',
          '--max-write-entries',
          '1',
          '--max-key-bytes',
          '10',
          '--warn-ratio',
          '0.5',
          '--json',
        ],
        { from: 'user' },
      );
      const parsed = JSON.parse(logSpy.mock.calls[0][0] as string) as {
        limits: Record<string, number>;
        oversized: unknown[];
        warnings: string[];
      };
      expect(parsed.limits).toEqual({
        maxReadEntries: 3,
        maxWriteEntries: 1,
        maxKeyBytes: 10,
        warnRatio: 0.5,
      });
      expect(parsed.oversized.length).toBeGreaterThan(0);
      expect(parsed.warnings.some((w) => w.includes('meets or exceeds'))).toBe(true);
    });

    it('rejects conflicting/missing inputs and invalid contract IDs', async () => {
      await contractFootprintCommand.parseAsync(['--xdr', 'AAAA', contractId, 'swap'], {
        from: 'user',
      });
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('not both'));
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      await contractFootprintCommand.parseAsync([], { from: 'user' });
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Provide either --xdr'));
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      await contractFootprintCommand.parseAsync([contractId], { from: 'user' });
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Provide either --xdr'));
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      await contractFootprintCommand.parseAsync(['INVALID_ID', 'swap'], { from: 'user' });
      expect(errorSpy).toHaveBeenCalledWith('❌ Invalid Soroban contract ID: "INVALID_ID"');
      expect(process.exitCode).toBe(1);
    });

    it('surfaces invalid threshold options and RPC failures as errors', async () => {
      await contractFootprintCommand.parseAsync(
        ['--xdr', footprint.toXDR('base64'), '--max-read-entries', '0'],
        { from: 'user' },
      );
      expect(errorSpy).toHaveBeenCalledWith(
        '❌ Error:',
        '--max-read-entries must be a positive integer, got "0"',
      );
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      await contractFootprintCommand.parseAsync(
        ['--xdr', footprint.toXDR('base64'), '--warn-ratio', '2'],
        { from: 'user' },
      );
      expect(errorSpy).toHaveBeenCalledWith(
        '❌ Error:',
        '--warn-ratio must be a number in (0, 1], got "2"',
      );
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      await contractFootprintCommand.parseAsync(['--xdr', 'garbage!!!'], { from: 'user' });
      expect(errorSpy).toHaveBeenCalledWith('❌ Error:', expect.any(String));
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      state.simulateMock.mockRejectedValueOnce(new Error('Network down'));
      await contractFootprintCommand.parseAsync([contractId, 'swap'], { from: 'user' });
      expect(errorSpy).toHaveBeenCalledWith('❌ Error:', 'Network down');
      expect(process.exitCode).toBe(1);
    });
  });
});
