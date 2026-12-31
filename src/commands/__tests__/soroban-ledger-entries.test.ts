import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  Account,
  Address,
  Contract,
  Keypair,
  Networks,
  StrKey,
  TransactionBuilder,
  rpc,
  xdr,
} from '@stellar/stellar-sdk';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  rpcUrl: '',
  calls: [] as xdr.LedgerKey[][],
  getLedgerEntriesMock: vi.fn(),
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
        getLedgerEntries(...keys: xdr.LedgerKey[]) {
          state.calls.push(keys);
          return state.getLedgerEntriesMock(...keys);
        }
      },
    },
  };
});

import {
  DEFAULT_EXPIRING_SOON_LEDGERS,
  MAX_LEDGER_ENTRIES_PER_REQUEST,
  buildLedgerEntriesReport,
  collectRequestedKeys,
  decodeLedgerEntryData,
  decodeLedgerKey,
  extractFootprintKeysFromTransaction,
  fetchLedgerEntriesBatched,
  formatLedgerEntriesReport,
  parseLedgerKeyXdr,
  sorobanLedgerEntriesCommand,
} from '../soroban-ledger-entries.js';
import { resolveNetwork } from '../../network.js';

const contractId = StrKey.encodeContract(Buffer.alloc(32, 1));
const contractAddress = new Address(contractId).toScAddress();
const accountId = xdr.PublicKey.publicKeyTypeEd25519(Buffer.alloc(32, 3));

const accountKey = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId }));
const contractKey = xdr.LedgerKey.contractData(
  new xdr.LedgerKeyContractData({
    contract: contractAddress,
    key: xdr.ScVal.scvSymbol('balance'),
    durability: xdr.ContractDataDurability.persistent,
  }),
);
const codeKey = xdr.LedgerKey.contractCode(
  new xdr.LedgerKeyContractCode({ hash: Buffer.alloc(32, 9) }),
);
const ttlKey = xdr.LedgerKey.ttl(new xdr.LedgerKeyTtl({ keyHash: Buffer.alloc(32, 4) }));

function makeContractDataEntryData(): xdr.LedgerEntryData {
  return xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(),
      contract: contractAddress,
      key: xdr.ScVal.scvSymbol('balance'),
      durability: xdr.ContractDataDurability.persistent,
      val: xdr.ScVal.scvU64(9007199254740995n),
    }),
  );
}

function makeAccountEntryData(): xdr.LedgerEntryData {
  return xdr.LedgerEntryData.account(
    new xdr.AccountEntry({
      accountId,
      balance: 1000n,
      seqNum: 1n,
      numSubEntries: 0,
      inflationDest: null,
      flags: 0,
      homeDomain: '',
      thresholds: Buffer.alloc(4),
      signers: [],
      ext: xdr.AccountEntryExt.v0(),
    }),
  );
}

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

function makeAssembledTransaction(): ReturnType<TransactionBuilder['build']> {
  const source = Keypair.random();
  return new TransactionBuilder(new Account(source.publicKey(), '0'), {
    fee: '100',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(new Contract(contractId).call('ping'))
    .setTimeout(30)
    .build();
}

function makeAssembledEnvelopeXdr(footprint: xdr.LedgerFootprint): string {
  const tx = makeAssembledTransaction();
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

function makePlainEnvelopeXdr(): string {
  return makeAssembledTransaction().toEnvelope().toXDR('base64');
}

describe('soroban-ledger-entries', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    state.config = {};
    state.rpcUrl = '';
    state.calls = [];
    state.getLedgerEntriesMock.mockReset();
    process.exitCode = undefined;
    for (const name of ['fromTx', 'rpcUrl', 'json']) {
      sorobanLedgerEntriesCommand.setOptionValue(name, undefined);
    }
    sorobanLedgerEntriesCommand.setOptionValue('batchSize', String(MAX_LEDGER_ENTRIES_PER_REQUEST));
    sorobanLedgerEntriesCommand.setOptionValue(
      'expiringWithin',
      String(DEFAULT_EXPIRING_SOON_LEDGERS),
    );
    sorobanLedgerEntriesCommand.setOptionValue('network', 'testnet');
    sorobanLedgerEntriesCommand.setOptionValueWithSource('network', 'testnet', 'default');
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  describe('LedgerKey parsing and decoding', () => {
    it('parses valid base64 LedgerKey XDR and rejects empty or malformed input', () => {
      const encoded = contractKey.toXDR('base64');
      expect(parseLedgerKeyXdr(`  ${encoded}  `).toXDR('base64')).toBe(encoded);
      expect(() => parseLedgerKeyXdr('   ')).toThrow(/must not be empty/);
      expect(() => parseLedgerKeyXdr('not-valid-xdr')).toThrow(/Invalid LedgerKey base64 XDR/);
    });

    it('decodes contractData, contractCode, ttl, and other ledger keys', () => {
      const decodedContract = decodeLedgerKey(contractKey);
      expect(decodedContract).toMatchObject({
        type: 'contractData',
        contractId,
        contractKey: 'balance',
        durability: 'persistent',
      });
      expect(decodeLedgerKey(codeKey)).toEqual({
        type: 'contractCode',
        hash: Buffer.alloc(32, 9).toString('hex'),
      });
      expect(decodeLedgerKey(ttlKey)).toEqual({
        type: 'ttl',
        keyHash: Buffer.alloc(32, 4).toString('hex'),
      });
      const decodedAccount = decodeLedgerKey(accountKey);
      expect(decodedAccount.type).toBe('account');
      expect(typeof decodedAccount.xdr).toBe('string');

      const throwingKey = {
        type: 'offer',
        toXdrObject: () => ({ offerId: 7n }),
        toXDR: () => {
          throw new Error('encode failed');
        },
      } as unknown as xdr.LedgerKey;
      expect(decodeLedgerKey(throwingKey)).toEqual({ type: 'offer', data: { offerId: '7' } });
    });

    it('decodes LedgerEntryData variants and generic entries', () => {
      const contractData = decodeLedgerEntryData(makeContractDataEntryData());
      expect(contractData).toMatchObject({
        type: 'contractData',
        contractId,
        key: 'balance',
        durability: 'persistent',
        value: 9007199254740995n,
      });

      const codeEntry = xdr.LedgerEntryData.contractCode(
        new xdr.ContractCodeEntry({
          ext: xdr.ContractCodeEntryExt.v0(),
          hash: Buffer.alloc(32, 9),
          code: Buffer.from([1, 2, 3, 4]),
        }),
      );
      expect(decodeLedgerEntryData(codeEntry)).toEqual({
        type: 'contractCode',
        hash: Buffer.alloc(32, 9).toString('hex'),
        codeSize: 4,
      });

      const ttlEntry = xdr.LedgerEntryData.ttl(
        new xdr.TtlEntry({ keyHash: Buffer.alloc(32, 4), liveUntilLedgerSeq: 250 }),
      );
      expect(decodeLedgerEntryData(ttlEntry)).toEqual({
        type: 'ttl',
        keyHash: Buffer.alloc(32, 4).toString('hex'),
        liveUntilLedgerSeq: 250,
      });

      const accountEntry = decodeLedgerEntryData(makeAccountEntryData());
      expect(accountEntry.type).toBe('account');
      expect(accountEntry.xdr).toEqual(expect.any(String));
      expect(accountEntry.data).toEqual(expect.any(Object));

      const plainContractData = {
        type: 'contractData',
        contractData: {
          contract: { toXDR: () => 'RAW_ADDRESS' },
          key: { toXDR: () => 'RAW_KEY' },
          durability: 'temporary',
          val: xdr.ScVal.scvU32(7),
        },
      } as unknown as xdr.LedgerEntryData;
      expect(decodeLedgerEntryData(plainContractData)).toEqual({
        type: 'contractData',
        contractId: 'RAW_ADDRESS',
        key: 'RAW_KEY',
        durability: 'temporary',
        value: 7,
      });

      const plainNoAddressXdr = {
        type: 'contractData',
        contractData: {
          contract: { kind: 'fake' },
          key: xdr.ScVal.scvSymbol('k'),
          durability: { name: 'persistent' },
          val: xdr.ScVal.scvSymbol('v'),
        },
      } as unknown as xdr.LedgerEntryData;
      expect(decodeLedgerEntryData(plainNoAddressXdr)).toMatchObject({
        contractId: { kind: 'fake' },
        key: 'k',
        value: 'v',
      });

      const plainCode = {
        type: 'contractCode',
        contractCode: {},
      } as unknown as xdr.LedgerEntryData;
      expect(decodeLedgerEntryData(plainCode)).toEqual({
        type: 'contractCode',
        hash: null,
        codeSize: null,
      });

      const plainTtl = { type: 'ttl', ttl: {} } as unknown as xdr.LedgerEntryData;
      expect(decodeLedgerEntryData(plainTtl)).toEqual({
        type: 'ttl',
        keyHash: null,
        liveUntilLedgerSeq: null,
      });

      const fallbackEntry = {
        type: 'offer',
      } as unknown as xdr.LedgerEntryData;
      expect(decodeLedgerEntryData(fallbackEntry)).toEqual({
        type: 'offer',
        data: { type: 'offer' },
      });

      const fallbackXdrObject = {
        type: 'offer',
        toXdrObject: () => ({ sellerId: { payload: 1 } }),
      } as unknown as xdr.LedgerEntryData;
      expect(decodeLedgerEntryData(fallbackXdrObject)).toEqual({
        type: 'offer',
        data: { sellerId: { payload: 1 } },
      });

      const fallbackNoToXdr = {
        type: 'offer',
      } as unknown as xdr.LedgerEntryData;
      expect(decodeLedgerEntryData(fallbackNoToXdr).type).toBe('offer');

      const fakeScVal = {
        get type(): string {
          throw new Error('unsupported scval');
        },
        toXDR: () => 'SCVAL_BASE64',
      } as unknown as xdr.ScVal;
      const fakeEntry = {
        type: 'contractData',
        contractData: {
          contract: contractAddress,
          key: fakeScVal,
          durability: xdr.ContractDataDurability.temporary,
          val: xdr.ScVal.scvU32(1),
        },
      } as unknown as xdr.LedgerEntryData;
      expect(decodeLedgerEntryData(fakeEntry).key).toBe('SCVAL_BASE64');

      const plainFakeScVal = Object.defineProperty({}, 'type', {
        enumerable: false,
        get() {
          throw new Error('unsupported scval');
        },
      }) as unknown as xdr.ScVal;
      const plainFakeEntry = {
        type: 'contractData',
        contractData: {
          contract: contractAddress,
          key: plainFakeScVal,
          durability: xdr.ContractDataDurability.temporary,
          val: xdr.ScVal.scvU32(1),
        },
      } as unknown as xdr.LedgerEntryData;
      expect(decodeLedgerEntryData(plainFakeEntry).key).toEqual({});
    });
  });

  describe('footprint extraction', () => {
    it('extracts read-only and read-write keys from a v1 Soroban envelope', () => {
      const envelopeXdr = makeAssembledEnvelopeXdr(makeFootprint([contractKey], [codeKey]));
      const extracted = extractFootprintKeysFromTransaction(envelopeXdr);
      expect(extracted.readOnly.map((key) => key.toXDR('base64'))).toEqual([
        contractKey.toXDR('base64'),
      ]);
      expect(extracted.readWrite.map((key) => key.toXDR('base64'))).toEqual([
        codeKey.toXDR('base64'),
      ]);
    });

    it('extracts footprint keys from a fee-bump envelope', () => {
      const inner = xdr.TransactionEnvelope.fromXDR(
        makeAssembledEnvelopeXdr(makeFootprint([], [contractKey])),
        'base64',
      );
      const feeBump = TransactionBuilder.buildFeeBumpTransaction(
        Keypair.random(),
        '2000',
        TransactionBuilder.fromXDR(inner.toXDR('base64'), Networks.TESTNET) as never,
        Networks.TESTNET,
      );
      const extracted = extractFootprintKeysFromTransaction(feeBump.toEnvelope().toXDR('base64'));
      expect(extracted.readOnly).toHaveLength(0);
      expect(extracted.readWrite.map((key) => key.toXDR('base64'))).toEqual([
        contractKey.toXDR('base64'),
      ]);
    });

    it('rejects empty, malformed, and non-Soroban envelopes', () => {
      expect(() => extractFootprintKeysFromTransaction('  ')).toThrow(/must not be empty/);
      expect(() => extractFootprintKeysFromTransaction('garbage')).toThrow(
        /Invalid transaction envelope base64 XDR/,
      );
      expect(() => extractFootprintKeysFromTransaction(makePlainEnvelopeXdr())).toThrow(
        /no Soroban footprint/,
      );
    });
  });

  describe('key collection and batching', () => {
    it('deduplicates keys and merges read-only/read-write footprints', () => {
      const requested = collectRequestedKeys([
        { key: contractKey, footprint: 'readOnly' },
        { key: contractKey, footprint: 'readWrite' },
        { key: contractKey, footprint: 'readOnly' },
        { key: codeKey },
      ]);
      expect(requested).toHaveLength(2);
      expect(requested[0].footprints).toEqual(['readOnly', 'readWrite']);
      expect(requested[1].footprints).toEqual([]);
    });

    it('splits requests into batches of at most 200 keys and keeps the latest ledger', async () => {
      const requested = Array.from({ length: 205 }, (_, index) =>
        collectRequestedKeys([
          {
            key: xdr.LedgerKey.contractData(
              new xdr.LedgerKeyContractData({
                contract: contractAddress,
                key: xdr.ScVal.scvSymbol(`k${index}`),
                durability: xdr.ContractDataDurability.persistent,
              }),
            ),
          },
        ]),
      ).flat();
      const server = {
        getLedgerEntries: vi
          .fn()
          .mockResolvedValueOnce({
            entries: [{ lastModifiedLedgerSeq: 1 }],
            latestLedger: 110,
          })
          .mockResolvedValueOnce({
            entries: [{ lastModifiedLedgerSeq: 2 }],
            latestLedger: 120,
          }),
      };
      const result = await fetchLedgerEntriesBatched(server, requested, 200);
      expect(server.getLedgerEntries).toHaveBeenCalledTimes(2);
      expect((server.getLedgerEntries.mock.calls[0] as unknown[]).length).toBe(200);
      expect((server.getLedgerEntries.mock.calls[1] as unknown[]).length).toBe(5);
      expect(result.latestLedger).toBe(120);
      expect(result.entries).toHaveLength(2);
    });

    it('uses the default batch size and validates invalid batch sizes', async () => {
      const requested = collectRequestedKeys([{ key: contractKey }]);
      const server = {
        getLedgerEntries: vi.fn().mockResolvedValueOnce({ entries: [], latestLedger: 0 }),
      };
      await expect(fetchLedgerEntriesBatched(server, requested)).resolves.toEqual({
        entries: [],
        latestLedger: 0,
      });
      await expect(fetchLedgerEntriesBatched(server, [])).resolves.toEqual({
        entries: [],
        latestLedger: 0,
      });
      await expect(fetchLedgerEntriesBatched(server, requested, 0)).rejects.toThrow(
        /between 1 and 200/,
      );
      await expect(fetchLedgerEntriesBatched(server, requested, 201)).rejects.toThrow(
        /between 1 and 200/,
      );
    });
  });

  describe('report building and formatting', () => {
    it('classifies live, expiring-soon, expired, and missing entries', () => {
      const liveUntilKey = xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData({
          contract: contractAddress,
          key: xdr.ScVal.scvSymbol('soon'),
          durability: xdr.ContractDataDurability.persistent,
        }),
      );
      const expiredKey = xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData({
          contract: contractAddress,
          key: xdr.ScVal.scvSymbol('expired'),
          durability: xdr.ContractDataDurability.persistent,
        }),
      );
      const missingKey = xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData({
          contract: contractAddress,
          key: xdr.ScVal.scvSymbol('missing'),
          durability: xdr.ContractDataDurability.persistent,
        }),
      );
      const requested = collectRequestedKeys([
        { key: contractKey, footprint: 'readOnly' },
        { key: liveUntilKey, footprint: 'readWrite' },
        { key: expiredKey },
        { key: missingKey },
      ]);
      const report = buildLedgerEntriesReport(
        requested,
        [
          {
            key: contractKey,
            lastModifiedLedgerSeq: 90,
            liveUntilLedgerSeq: 500,
            val: makeContractDataEntryData(),
          },
          {
            key: liveUntilKey.toXDR('base64') as unknown as xdr.LedgerKey,
            lastModifiedLedgerSeq: 91,
            liveUntilLedgerSeq: 150,
            val: makeContractDataEntryData(),
          },
          {
            key: expiredKey,
            lastModifiedLedgerSeq: 80,
            liveUntilLedgerSeq: 50,
            val: makeContractDataEntryData(),
          },
        ],
        { network: 'testnet', latestLedger: 100, expiringWithinLedgers: 100 },
      );

      expect(report).toMatchObject({
        network: 'testnet',
        latestLedger: 100,
        requestedKeys: 4,
        foundKeys: 3,
        missingKeys: 1,
        expiringSoonKeys: 1,
        expiringWithinLedgers: 100,
      });
      expect(report.entries.map((entry) => entry.status)).toEqual([
        'live',
        'expiring-soon',
        'expired',
        'missing',
      ]);
      expect(report.entries[0]).toMatchObject({
        found: true,
        missing: false,
        lastModifiedLedgerSeq: 90,
        liveUntilLedgerSeq: 500,
        remainingLedgers: 400,
        footprints: ['readOnly'],
      });
      expect(report.entries[1]).toMatchObject({
        remainingLedgers: 50,
        footprints: ['readWrite'],
      });
      expect(report.entries[2]).toMatchObject({ remainingLedgers: 0, status: 'expired' });
      expect(report.entries[3]).toMatchObject({
        found: false,
        missing: true,
        value: null,
        lastModifiedLedgerSeq: null,
        liveUntilLedgerSeq: null,
        remainingLedgers: null,
      });
    });

    it('falls back to key order for keyless entries and reads TTL from ttl entry data', () => {
      const requested = collectRequestedKeys([{ key: ttlKey }, { key: absentKey() }]);
      const ttlEntry = xdr.LedgerEntryData.ttl(
        new xdr.TtlEntry({ keyHash: Buffer.alloc(32, 4), liveUntilLedgerSeq: 250 }),
      );
      const report = buildLedgerEntriesReport(
        requested,
        [
          {
            lastModifiedLedgerSeq: 95,
            val: ttlEntry,
          } as unknown as rpc.Api.LedgerEntryResult,
        ],
        { network: 'testnet', latestLedger: 100, expiringWithinLedgers: 10 },
      );
      expect(report.entries[0].status).toBe('live');
      expect(report.entries[0].liveUntilLedgerSeq).toBe(250);
      expect(report.entries[0].remainingLedgers).toBe(150);
      expect(report.entries[1].status).toBe('missing');

      const badKeyEntry = {
        key: {
          toXDR: () => {
            throw new Error('bad key');
          },
        },
        lastModifiedLedgerSeq: 97,
        val: { type: 'account' },
      } as unknown as rpc.Api.LedgerEntryResult;
      const badKeyRequested = collectRequestedKeys([{ key: accountKey }]);
      const badKeyReport = buildLedgerEntriesReport(badKeyRequested, [badKeyEntry], {
        network: 'testnet',
        latestLedger: 100,
        expiringWithinLedgers: 10,
      });
      expect(badKeyReport.entries[0].status).toBe('live');
      expect(badKeyReport.entries[0].lastModifiedLedgerSeq).toBe(97);
      expect(badKeyReport.entries[0].liveUntilLedgerSeq).toBeNull();
      expect(badKeyReport.entries[0].remainingLedgers).toBeNull();

      const invalidKeyEntry = {
        key: 'not-a-valid-key',
        lastModifiedLedgerSeq: 96,
        val: makeContractDataEntryData(),
      } as unknown as rpc.Api.LedgerEntryResult;
      const fallbackReport = buildLedgerEntriesReport(badKeyRequested, [invalidKeyEntry], {
        network: 'testnet',
        latestLedger: 100,
        expiringWithinLedgers: 10,
      });
      expect(fallbackReport.entries[0].status).toBe('live');
      expect(fallbackReport.entries[0].lastModifiedLedgerSeq).toBe(96);

      const badValueReport = buildLedgerEntriesReport(
        badKeyRequested,
        [
          {
            key: accountKey,
            lastModifiedLedgerSeq: 10,
            val: null,
          } as unknown as rpc.Api.LedgerEntryResult,
        ],
        { network: 'testnet', latestLedger: 100, expiringWithinLedgers: 10 },
      );
      expect(badValueReport.entries[0].value).toBeNull();
    });

    it('throws for an invalid batch size inside batching (sanity)', async () => {
      const requested = collectRequestedKeys([{ key: contractKey }]);
      const server = { getLedgerEntries: vi.fn() };
      await expect(fetchLedgerEntriesBatched(server, requested, 1.5)).rejects.toThrow(
        /Batch size must be an integer/,
      );
    });

    it('formats a table with status labels and missing/soon/expired summaries', () => {
      const requested = collectRequestedKeys([
        { key: contractKey },
        { key: codeKey },
        { key: accountKey },
        { key: ttlKey },
      ]);
      const report = buildLedgerEntriesReport(
        requested,
        [
          {
            key: contractKey,
            lastModifiedLedgerSeq: 90,
            liveUntilLedgerSeq: 500,
            val: makeContractDataEntryData(),
          },
          {
            key: codeKey,
            lastModifiedLedgerSeq: 91,
            liveUntilLedgerSeq: 150,
            val: xdr.LedgerEntryData.contractCode(
              new xdr.ContractCodeEntry({
                ext: xdr.ContractCodeEntryExt.v0(),
                hash: Buffer.alloc(32, 9),
                code: Buffer.from([1, 2]),
              }),
            ),
          },
          {
            key: accountKey,
            lastModifiedLedgerSeq: 80,
            liveUntilLedgerSeq: 50,
            val: makeAccountEntryData(),
          },
        ],
        { network: 'testnet', latestLedger: 100, expiringWithinLedgers: 100 },
      );
      const output = formatLedgerEntriesReport(report);
      expect(output).toContain('Ledger entries on testnet (latest ledger 100)');
      expect(output).toContain('Requested 4 key(s): 3 found, 1 missing, 1 expiring soon');
      expect(output).toContain('lastModifiedLedgerSeq');
      expect(output).toContain('liveUntilLedgerSeq');
      expect(output).toContain('LIVE');
      expect(output).toContain('EXPIRING SOON');
      expect(output).toContain('EXPIRED');
      expect(output).toContain('MISSING');
      expect(output).toContain(`Missing keys (1):`);
      expect(output).toContain(`Expiring soon (1):`);
      expect(output).toContain(`Expired (1):`);
      expect(output).toContain(ttlKey.toXDR('base64'));
      expect(output).toContain('9007199254740995');

      const liveOnly = buildLedgerEntriesReport(
        collectRequestedKeys([{ key: contractKey }]),
        [
          {
            key: contractKey,
            lastModifiedLedgerSeq: 90,
            val: makeContractDataEntryData(),
          },
        ],
        { network: 'testnet', latestLedger: 100, expiringWithinLedgers: 10 },
      );
      const liveOutput = formatLedgerEntriesReport(liveOnly);
      expect(liveOutput).not.toContain('Missing keys');
      expect(liveOutput).not.toContain('Expiring soon (');
      expect(liveOutput).not.toContain('Expired (');
    });
  });

  describe('soroban-ledger-entries command', () => {
    it('queries positional keys and prints a table using saved config', async () => {
      state.config = { network: 'mainnet', rpcUrl: 'https://saved.example' };
      state.getLedgerEntriesMock.mockResolvedValueOnce({
        latestLedger: 100,
        entries: [
          {
            key: contractKey,
            lastModifiedLedgerSeq: 90,
            liveUntilLedgerSeq: 500,
            val: makeContractDataEntryData(),
          },
        ],
      });

      await sorobanLedgerEntriesCommand.parseAsync([
        'node',
        'soroban-ledger-entries',
        contractKey.toXDR('base64'),
        accountKey.toXDR('base64'),
      ]);

      expect(state.rpcUrl).toBe('https://saved.example');
      expect(state.calls).toHaveLength(1);
      expect(state.calls[0].map((key) => key.toXDR('base64'))).toEqual([
        contractKey.toXDR('base64'),
        accountKey.toXDR('base64'),
      ]);
      const output = String(logSpy.mock.calls[0][0]);
      expect(output).toContain('Ledger entries on mainnet');
      expect(output).toContain('1 missing');
      expect(process.exitCode).toBeUndefined();
    });

    it('uses CLI network and RPC URL overrides and outputs JSON', async () => {
      state.config = { network: 'mainnet', rpcUrl: 'https://saved.example' };
      state.getLedgerEntriesMock.mockResolvedValueOnce({
        latestLedger: 100,
        entries: [
          {
            key: contractKey,
            lastModifiedLedgerSeq: 90,
            liveUntilLedgerSeq: 150,
            val: makeContractDataEntryData(),
          },
        ],
      });

      await sorobanLedgerEntriesCommand.parseAsync([
        'node',
        'soroban-ledger-entries',
        contractKey.toXDR('base64'),
        codeKey.toXDR('base64'),
        '-n',
        'testnet',
        '--rpc-url',
        'https://cli.example',
        '--expiring-within',
        '60',
        '--json',
      ]);

      expect(state.rpcUrl).toBe('https://cli.example');
      const parsed = JSON.parse(String(logSpy.mock.calls[0][0]));
      expect(parsed.network).toBe('testnet');
      expect(parsed.expiringWithinLedgers).toBe(60);
      expect(parsed.foundKeys).toBe(1);
      expect(parsed.missingKeys).toBe(1);
      expect(parsed.expiringSoonKeys).toBe(1);
      expect(parsed.entries[0].status).toBe('expiring-soon');
      expect(parsed.entries[0].value.value).toBe('9007199254740995');
      expect(process.exitCode).toBeUndefined();
    });

    it('extracts footprint keys from --from-tx and queries read-only and read-write keys', async () => {
      const envelopeXdr = makeAssembledEnvelopeXdr(makeFootprint([contractKey], [codeKey]));
      state.getLedgerEntriesMock.mockResolvedValueOnce({
        latestLedger: 100,
        entries: [
          {
            key: contractKey,
            lastModifiedLedgerSeq: 90,
            val: makeContractDataEntryData(),
          },
          {
            key: codeKey,
            lastModifiedLedgerSeq: 91,
            val: {
              type: 'contractCode',
              contractCode: { code: Uint8Array.from([1, 2]) },
            },
          },
        ],
      });

      await sorobanLedgerEntriesCommand.parseAsync([
        'node',
        'soroban-ledger-entries',
        '--from-tx',
        envelopeXdr,
        '--json',
      ]);

      expect(state.calls[0].map((key) => key.toXDR('base64'))).toEqual([
        contractKey.toXDR('base64'),
        codeKey.toXDR('base64'),
      ]);
      const parsed = JSON.parse(String(logSpy.mock.calls[0][0]));
      expect(parsed.entries[0].footprints).toEqual(['readOnly']);
      expect(parsed.entries[1].footprints).toEqual(['readWrite']);
      expect(parsed.entries[1].value).toEqual({
        type: 'contractCode',
        hash: null,
        codeSize: 2,
      });
      expect(process.exitCode).toBeUndefined();
    });

    it('splits CLI requests with --batch-size and uses default network when config is empty', async () => {
      state.getLedgerEntriesMock
        .mockResolvedValueOnce({
          latestLedger: 100,
          entries: [
            {
              key: contractKey,
              lastModifiedLedgerSeq: 90,
              val: makeContractDataEntryData(),
            },
          ],
        })
        .mockResolvedValueOnce({
          latestLedger: 110,
          entries: [],
        });

      await sorobanLedgerEntriesCommand.parseAsync([
        'node',
        'soroban-ledger-entries',
        contractKey.toXDR('base64'),
        codeKey.toXDR('base64'),
        '--batch-size',
        '1',
        '--json',
      ]);

      expect(state.rpcUrl).toBe(resolveNetwork('testnet').rpcUrl);
      expect(state.calls).toHaveLength(2);
      expect(state.calls[0]).toHaveLength(1);
      expect(state.calls[1]).toHaveLength(1);
      const parsed = JSON.parse(String(logSpy.mock.calls[0][0]));
      expect(parsed.network).toBe('testnet');
      expect(parsed.latestLedger).toBe(110);
      expect(parsed.foundKeys).toBe(1);
      expect(parsed.missingKeys).toBe(1);
      expect(process.exitCode).toBeUndefined();
    });

    it('reports argument validation errors with exit code 1', async () => {
      await sorobanLedgerEntriesCommand.parseAsync(['node', 'soroban-ledger-entries']);
      expect(process.exitCode).toBe(1);
      expect(errorSpy.mock.calls.flat().join(' ')).toContain('Provide at least one');

      process.exitCode = undefined;
      errorSpy.mockClear();
      await sorobanLedgerEntriesCommand.parseAsync([
        'node',
        'soroban-ledger-entries',
        contractKey.toXDR('base64'),
        '--from-tx',
        makeAssembledEnvelopeXdr(makeFootprint([contractKey], [])),
      ]);
      expect(process.exitCode).toBe(1);
      expect(errorSpy.mock.calls.flat().join(' ')).toContain('not both');

      process.exitCode = undefined;
      errorSpy.mockClear();
      await sorobanLedgerEntriesCommand.parseAsync([
        'node',
        'soroban-ledger-entries',
        contractKey.toXDR('base64'),
        '--batch-size',
        '201',
      ]);
      expect(process.exitCode).toBe(1);
      expect(errorSpy.mock.calls.flat().join(' ')).toContain('--batch-size');

      process.exitCode = undefined;
      errorSpy.mockClear();
      await sorobanLedgerEntriesCommand.parseAsync([
        'node',
        'soroban-ledger-entries',
        contractKey.toXDR('base64'),
        '--expiring-within',
        '0',
      ]);
      expect(process.exitCode).toBe(1);
      expect(errorSpy.mock.calls.flat().join(' ')).toContain('--expiring-within');
    });

    it('reports malformed key and tx XDR errors with exit code 1 without calling RPC', async () => {
      await sorobanLedgerEntriesCommand.parseAsync([
        'node',
        'soroban-ledger-entries',
        'not-base64-xdr',
      ]);
      expect(process.exitCode).toBe(1);
      expect(errorSpy.mock.calls.flat().join(' ')).toContain('Invalid LedgerKey XDR at position 1');
      expect(state.calls).toHaveLength(0);

      process.exitCode = undefined;
      errorSpy.mockClear();
      await sorobanLedgerEntriesCommand.parseAsync([
        'node',
        'soroban-ledger-entries',
        '--from-tx',
        'garbage-tx-xdr',
      ]);
      expect(process.exitCode).toBe(1);
      expect(errorSpy.mock.calls.flat().join(' ')).toContain(
        'Invalid transaction envelope base64 XDR',
      );
      expect(state.calls).toHaveLength(0);

      process.exitCode = undefined;
      errorSpy.mockClear();
      await sorobanLedgerEntriesCommand.parseAsync([
        'node',
        'soroban-ledger-entries',
        '--from-tx',
        makePlainEnvelopeXdr(),
      ]);
      expect(process.exitCode).toBe(1);
      expect(errorSpy.mock.calls.flat().join(' ')).toContain('no Soroban footprint');
      expect(state.calls).toHaveLength(0);
    });

    it('reports RPC errors and emits JSON errors when --json is set', async () => {
      state.getLedgerEntriesMock.mockRejectedValueOnce(new Error('rpc unavailable'));
      await sorobanLedgerEntriesCommand.parseAsync([
        'node',
        'soroban-ledger-entries',
        contractKey.toXDR('base64'),
        '--json',
      ]);
      expect(process.exitCode).toBe(1);
      const errorOutput = errorSpy.mock.calls.flat().join(' ');
      const parsed = JSON.parse(errorOutput);
      expect(parsed.error).toContain('rpc unavailable');
      expect(logSpy).not.toHaveBeenCalled();
    });

    it('reports RPC errors in text mode with hints', async () => {
      state.getLedgerEntriesMock.mockRejectedValueOnce(new Error('network timeout'));
      await sorobanLedgerEntriesCommand.parseAsync([
        'node',
        'soroban-ledger-entries',
        contractKey.toXDR('base64'),
      ]);
      expect(process.exitCode).toBe(1);
      expect(errorSpy.mock.calls.flat().join(' ')).toContain('network timeout');
    });
  });
});

function absentKey(): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: contractAddress,
      key: xdr.ScVal.scvSymbol('absent'),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
}
