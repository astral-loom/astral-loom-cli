import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  Account,
  Asset,
  Keypair,
  Memo,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  xdr,
} from '@stellar/stellar-sdk';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  horizonAccountMock: vi.fn(),
  horizonSubmitMock: vi.fn(),
  rpcSimulateMock: vi.fn(),
}));

vi.mock('../commands/config.js', () => ({
  readConfig: () => state.config,
}));

vi.mock('@stellar/stellar-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stellar/stellar-sdk')>();
  return {
    ...actual,
    Horizon: {
      ...actual.Horizon,
      Server: class MockHorizonServer {
        accounts() {
          return {
            accountId: () => ({
              call: state.horizonAccountMock,
            }),
          };
        }
        submitTransaction(tx: unknown) {
          return state.horizonSubmitMock(tx);
        }
      },
    },
    rpc: {
      ...actual.rpc,
      Server: class MockRpcServer {
        simulateTransaction(tx: unknown) {
          return state.rpcSimulateMock(tx);
        }
      },
    },
  };
});

import { accountCommand } from '../commands/account.js';
import { balanceCommand } from '../commands/balance.js';
import { sorobanInvokeCommand } from '../commands/soroban-invoke.js';
import { submitCommand } from '../commands/submit.js';
import { xdrCommand } from '../commands/xdr.js';
import {
  JSON_OUTPUT_CONTRACT_VERSION,
  JSON_OUTPUT_SCHEMA_METADATA,
  JSON_OUTPUT_SCHEMA_NAMES,
  JSON_SCHEMA_DRAFT,
  JSON_SCHEMA_VERSION,
  type JsonOutputSchemaName,
} from '../schemas.js';

const REPO_ROOT = resolve(__dirname, '../..');
const SCHEMA_DIR = resolve(REPO_ROOT, 'schemas');

type Schema = boolean | Record<string, unknown>;
type SchemaRoot = Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asSchema(value: unknown, location: string): Schema {
  if (typeof value === 'boolean' || isRecord(value)) return value as Schema;
  throw new Error(`Invalid schema value at ${location}`);
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length && left.every((item, index) => deepEqual(item, right[index]))
    );
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    return (
      leftKeys.length === rightKeys.length &&
      leftKeys.every((key) => Object.hasOwn(right, key) && deepEqual(left[key], right[key]))
    );
  }
  return false;
}

function describeValue(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case 'null':
      return value === null;
    case 'array':
      return Array.isArray(value);
    case 'object':
      return isRecord(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'string':
      return typeof value === 'string';
    case 'boolean':
      return typeof value === 'boolean';
    default:
      return false;
  }
}

function resolveRef(root: SchemaRoot, ref: string): Schema {
  if (!ref.startsWith('#/')) throw new Error(`Unsupported $ref: ${ref}`);
  let current: unknown = root;
  for (const rawSegment of ref.slice(2).split('/')) {
    const segment = rawSegment.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!isRecord(current) || !Object.hasOwn(current, segment)) {
      throw new Error(`Unresolved $ref: ${ref}`);
    }
    current = current[segment];
  }
  return asSchema(current, ref);
}

function validateSchema(
  value: unknown,
  schema: Schema,
  root: SchemaRoot,
  path = '$',
  errors: string[] = [],
): string[] {
  if (typeof schema === 'boolean') {
    if (!schema) errors.push(`${path}: schema always fails`);
    return errors;
  }

  if (typeof schema.$ref === 'string') {
    validateSchema(value, resolveRef(root, schema.$ref), root, path, errors);
  }

  if (typeof schema.type === 'string' || Array.isArray(schema.type)) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const matches = types.some((type) => typeof type === 'string' && matchesType(value, type));
    if (!matches) {
      errors.push(`${path}: expected type ${types.join('|')}, got ${describeValue(value)}`);
    }
  }

  if (Object.hasOwn(schema, 'const') && !deepEqual(value, schema.const)) {
    errors.push(`${path}: expected constant ${JSON.stringify(schema.const)}`);
  }

  if (Array.isArray(schema.enum) && !schema.enum.some((entry) => deepEqual(value, entry))) {
    errors.push(`${path}: value is not in enum`);
  }

  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf) {
      validateSchema(value, asSchema(branch, `${path}.allOf`), root, path, errors);
    }
  }

  if (Array.isArray(schema.anyOf)) {
    const matches = schema.anyOf.filter(
      (branch) =>
        validateSchema(value, asSchema(branch, `${path}.anyOf`), root, path, []).length === 0,
    );
    if (matches.length === 0) errors.push(`${path}: no anyOf branch matched`);
  }

  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter(
      (branch) =>
        validateSchema(value, asSchema(branch, `${path}.oneOf`), root, path, []).length === 0,
    );
    if (matches.length !== 1) {
      errors.push(`${path}: expected one oneOf match, got ${matches.length}`);
    }
  }

  if (schema.not !== undefined) {
    const forbidden = validateSchema(value, asSchema(schema.not, `${path}.not`), root, path, []);
    if (forbidden.length === 0) errors.push(`${path}: matched forbidden "not" schema`);
  }

  if (isRecord(value)) {
    const properties = isRecord(schema.properties) ? schema.properties : {};

    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (typeof key === 'string' && !Object.hasOwn(value, key)) {
          errors.push(`${path}.${key}: required property is missing`);
        }
      }
    }

    const keyCount = Object.keys(value).length;
    if (typeof schema.minProperties === 'number' && keyCount < schema.minProperties) {
      errors.push(`${path}: expected at least ${schema.minProperties} properties, got ${keyCount}`);
    }
    if (typeof schema.maxProperties === 'number' && keyCount > schema.maxProperties) {
      errors.push(`${path}: expected at most ${schema.maxProperties} properties, got ${keyCount}`);
    }

    for (const [key, propertySchema] of Object.entries(properties)) {
      if (Object.hasOwn(value, key)) {
        validateSchema(
          value[key],
          asSchema(propertySchema, `${path}.properties.${key}`),
          root,
          `${path}.${key}`,
          errors,
        );
      }
    }

    if (schema.additionalProperties !== undefined) {
      for (const key of Object.keys(value)) {
        if (Object.hasOwn(properties, key)) continue;
        if (schema.additionalProperties === false) {
          errors.push(`${path}.${key}: additional property is not allowed`);
        } else if (schema.additionalProperties !== true) {
          validateSchema(
            value[key],
            asSchema(schema.additionalProperties, `${path}.additionalProperties`),
            root,
            `${path}.${key}`,
            errors,
          );
        }
      }
    }

    if (schema.propertyNames !== undefined) {
      const nameSchema = asSchema(schema.propertyNames, `${path}.propertyNames`);
      for (const key of Object.keys(value)) {
        validateSchema(key, nameSchema, root, `${path}[${JSON.stringify(key)}]`, errors);
      }
    }
  }

  if (Array.isArray(value)) {
    if (schema.items !== undefined) {
      const itemSchema = asSchema(schema.items, `${path}.items`);
      value.forEach((item, index) => {
        validateSchema(item, itemSchema, root, `${path}[${index}]`, errors);
      });
    }
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      errors.push(`${path}: expected at least ${schema.minItems} items, got ${value.length}`);
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      errors.push(`${path}: expected at most ${schema.maxItems} items, got ${value.length}`);
    }
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push(`${path}: string is shorter than ${schema.minLength}`);
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push(`${path}: string is longer than ${schema.maxLength}`);
    }
    if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern).test(value)) {
      errors.push(`${path}: string does not match pattern ${schema.pattern}`);
    }
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${path}: value is below minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`${path}: value is above maximum ${schema.maximum}`);
    }
  }

  return errors;
}

function loadSchemaRoot(name: JsonOutputSchemaName): SchemaRoot {
  const raw = readFileSync(resolve(SCHEMA_DIR, `${name}.schema.json`), 'utf-8');
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) throw new Error(`${name} schema must be a JSON object`);
  return parsed;
}

const schemas = Object.fromEntries(
  JSON_OUTPUT_SCHEMA_NAMES.map((name) => [name, loadSchemaRoot(name)]),
) as Record<JsonOutputSchemaName, SchemaRoot>;

function validateOutput(name: JsonOutputSchemaName, payload: unknown): string[] {
  return validateSchema(payload, schemas[name], schemas[name]);
}

function expectValid(name: JsonOutputSchemaName, payload: unknown): void {
  const errors = validateOutput(name, payload);
  expect(errors, `${name} schema errors: ${errors.join('; ')}`).toEqual([]);
}

function expectInvalid(name: JsonOutputSchemaName, payload: unknown): void {
  const errors = validateOutput(name, payload);
  expect(errors.length, `expected ${name} validation to fail`).toBeGreaterThan(0);
}

function makeSignedXdr(passphrase: string): string {
  const kp = Keypair.random();
  const tx = new TransactionBuilder(new Account(kp.publicKey(), '1'), {
    fee: '100',
    networkPassphrase: passphrase,
  })
    .addOperation(
      Operation.payment({
        destination: Keypair.random().publicKey(),
        asset: Asset.native(),
        amount: '1',
      }),
    )
    .setTimeout(180)
    .build();
  tx.sign(kp);
  return tx.toXDR();
}

describe('JSON output schema metadata', () => {
  it('uses Draft 2020-12 and exports matching version metadata for every schema', () => {
    const manifestRaw = readFileSync(resolve(SCHEMA_DIR, 'manifest.json'), 'utf-8');
    const manifest = JSON.parse(manifestRaw) as {
      schemaVersion: string;
      contractVersion: string;
      jsonSchemaDraft: string;
      schemas: Record<string, unknown>;
    };

    expect(manifest.schemaVersion).toBe(JSON_SCHEMA_VERSION);
    expect(manifest.contractVersion).toBe(JSON_OUTPUT_CONTRACT_VERSION);
    expect(manifest.jsonSchemaDraft).toBe(JSON_SCHEMA_DRAFT);
    expect(Object.keys(manifest.schemas).sort()).toEqual([...JSON_OUTPUT_SCHEMA_NAMES].sort());

    for (const name of JSON_OUTPUT_SCHEMA_NAMES) {
      const schema = schemas[name];
      const metadata = JSON_OUTPUT_SCHEMA_METADATA[name];
      expect(schema.$schema).toBe(JSON_SCHEMA_DRAFT);
      expect(schema.$id).toBe(metadata.id);
      expect(schema['x-schema-version']).toBe(metadata.version);
      expect(metadata.version).toBe(JSON_SCHEMA_VERSION);
      expect(metadata.file).toBe(`schemas/${name}.schema.json`);
      expect(manifest.schemas[name]).toEqual(metadata);
      expect(existsSync(resolve(REPO_ROOT, metadata.file))).toBe(true);
    }
  });
});

describe('JSON output contract tests', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    state.config = {};
    state.horizonAccountMock.mockReset();
    state.horizonSubmitMock.mockReset();
    state.rpcSimulateMock.mockReset();
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    delete process.env.LOOM_CONFIRM_MAINNET;
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  function lastJson(spy: ReturnType<typeof vi.spyOn>): unknown {
    const call = spy.mock.calls.at(-1);
    if (!call) throw new Error('Expected a JSON log call');
    return JSON.parse(String(call[0])) as unknown;
  }

  describe('account-generate', () => {
    it('validates the live --json output and rejects missing or retyped fields', async () => {
      await accountCommand.parseAsync(['node', 'account', 'generate', '--json']);
      const payload = lastJson(logSpy) as Record<string, unknown>;
      expectValid('account-generate', payload);

      expectInvalid('account-generate', { publicKey: payload.publicKey });
      expectInvalid('account-generate', { ...payload, publicKey: 123 });
      expectInvalid('account-generate', { ...payload, secretKey: null });
      expectInvalid('account-generate', { ...payload, unexpected: true });
    });
  });

  describe('xdr-decode', () => {
    it('validates --json output for every supported XDR type', async () => {
      const kp = Keypair.random();
      const tx = new TransactionBuilder(new Account(kp.publicKey(), '42'), {
        fee: '100',
        networkPassphrase: Networks.TESTNET,
      })
        .addOperation(
          Operation.payment({
            destination: Keypair.random().publicKey(),
            asset: Asset.native(),
            amount: '10',
          }),
        )
        .setTimeout(180)
        .build();

      const samples: Array<{ type: string; xdrStr: string }> = [
        { type: 'TransactionEnvelope', xdrStr: tx.toXDR() },
        {
          type: 'ScVal',
          xdrStr: nativeToScVal(18446744073709551615n, { type: 'u64' }).toXdr('base64'),
        },
        { type: 'ScVal', xdrStr: xdr.ScVal.scvSymbol('admin').toXdr('base64') },
        { type: 'ScVal', xdrStr: xdr.ScVal.scvVoid().toXdr('base64') },
        {
          type: 'LedgerKey',
          xdrStr: xdr.LedgerKey.account(
            new xdr.LedgerKeyAccount({ accountId: kp.xdrPublicKey() }),
          ).toXdr('base64'),
        },
        { type: 'Memo', xdrStr: Memo.text('hello').toXDRObject().toXdr('base64') },
        { type: 'Memo', xdrStr: Memo.none().toXDRObject().toXdr('base64') },
        {
          type: 'Asset',
          xdrStr: new Asset('USDC', kp.publicKey()).toXDRObject().toXdr('base64'),
        },
        { type: 'Asset', xdrStr: Asset.native().toXDRObject().toXdr('base64') },
      ];

      for (const { type, xdrStr } of samples) {
        logSpy.mockClear();
        await xdrCommand.parseAsync(['node', 'xdr', 'decode', '--type', type, xdrStr, '--json']);
        expect(process.exitCode).toBeUndefined();
        expectValid('xdr-decode', lastJson(logSpy));
      }
    });

    it('rejects dropped required fields and unexpected type changes', async () => {
      const kp = Keypair.random();
      const tx = new TransactionBuilder(new Account(kp.publicKey(), '42'), {
        fee: '100',
        networkPassphrase: Networks.TESTNET,
      })
        .addOperation(
          Operation.payment({
            destination: Keypair.random().publicKey(),
            asset: Asset.native(),
            amount: '10',
          }),
        )
        .setTimeout(180)
        .build();

      await xdrCommand.parseAsync([
        'node',
        'xdr',
        'decode',
        '--type',
        'TransactionEnvelope',
        tx.toXDR(),
        '--json',
      ]);
      const decoded = lastJson(logSpy) as {
        tx: { tx: Record<string, unknown>; signatures: unknown[] };
      };
      const envelope = decoded.tx;

      expectInvalid('xdr-decode', {});
      expectInvalid('xdr-decode', { tx: { tx: envelope.tx } });
      expectInvalid('xdr-decode', {
        tx: { ...envelope, tx: { ...envelope.tx, fee: '100' } },
      });
      expectInvalid('xdr-decode', {
        tx: { tx: { ...envelope.tx, seq_num: 43 }, signatures: envelope.signatures },
      });
      expectInvalid('xdr-decode', { ...decoded, unexpected: true });

      expectInvalid('xdr-decode', { u64: 42 });
      expectInvalid('xdr-decode', { text: 42 });
      expectInvalid('xdr-decode', { credit_alphanum4: { asset_code: 'USDC' } });
      expectInvalid('xdr-decode', { unexpected: true });
    });
  });

  describe('soroban-invoke', () => {
    const contractId = StrKey.encodeContract(Buffer.alloc(32, 3));
    const source = Keypair.random().publicKey();

    it('validates successful, print-xdr, and error --json outputs', async () => {
      state.rpcSimulateMock.mockResolvedValueOnce({
        id: 'ok',
        latestLedger: 500,
        minResourceFee: '321',
        transactionData: {},
        result: { retval: nativeToScVal(42n, { type: 'i128' }), auth: [] },
      });
      await sorobanInvokeCommand.parseAsync([
        'node',
        'soroban-invoke',
        contractId,
        'balance',
        '--json',
      ]);
      const success = lastJson(logSpy);
      expectValid('soroban-invoke', success);

      await sorobanInvokeCommand.parseAsync([
        'node',
        'soroban-invoke',
        contractId,
        'balance',
        `address:${source}`,
        '--print-xdr',
        '--json',
      ]);
      const printXdr = lastJson(logSpy);
      expectValid('soroban-invoke', printXdr);

      state.rpcSimulateMock.mockResolvedValueOnce({
        id: 'r1',
        latestLedger: 500,
        minResourceFee: '100',
        transactionData: {},
        restorePreamble: { minResourceFee: '777', transactionData: {} },
      });
      await sorobanInvokeCommand.parseAsync([
        'node',
        'soroban-invoke',
        contractId,
        'archived',
        '--json',
      ]);
      const restore = lastJson(errorSpy);
      expectValid('soroban-invoke', restore);

      errorSpy.mockClear();
      state.rpcSimulateMock.mockResolvedValueOnce({
        id: 'e1',
        latestLedger: 500,
        error: 'HostError: Error(Contract, #3)',
      });
      await sorobanInvokeCommand.parseAsync([
        'node',
        'soroban-invoke',
        contractId,
        'fail',
        '--json',
      ]);
      const failure = lastJson(errorSpy);
      expectValid('soroban-invoke', failure);

      errorSpy.mockClear();
      await sorobanInvokeCommand.parseAsync(['node', 'soroban-invoke', 'BAD_ID', 'x', '--json']);
      expectValid('soroban-invoke', lastJson(errorSpy));

      const successRecord = success as Record<string, unknown>;
      expectInvalid('soroban-invoke', { ...successRecord, minResourceFee: 321 });
      expectInvalid('soroban-invoke', { ...successRecord, network: 123 });
      expectInvalid('soroban-invoke', { ...successRecord, unexpected: true });
      const withoutReturn = { ...successRecord };
      delete withoutReturn.returnValue;
      expectInvalid('soroban-invoke', withoutReturn);

      const printRecord = printXdr as Record<string, unknown>;
      expectInvalid('soroban-invoke', { ...printRecord, xdr: 42 });
      const withoutXdr = { ...printRecord };
      delete withoutXdr.xdr;
      expectInvalid('soroban-invoke', withoutXdr);

      expectInvalid('soroban-invoke', { error: 'boom' });
      expectInvalid('soroban-invoke', { error: 42, hint: [] });
      expectInvalid('soroban-invoke', {
        error: 'RESTORE_REQUIRED',
        restoreMinResourceFee: 777,
        hint: [],
      });
    });
  });

  describe('balance', () => {
    const account = Keypair.random().publicKey();
    const issuer = Keypair.random().publicKey();

    it('validates success and error --json outputs and rejects schema drift', async () => {
      state.horizonAccountMock.mockResolvedValueOnce({
        balances: [
          { asset_type: 'native', balance: '100.0000000' },
          {
            asset_type: 'credit_alphanum4',
            asset_code: 'USDC',
            asset_issuer: issuer,
            balance: '25.0000000',
            limit: '1000.0000000',
          },
          {
            asset_type: 'liquidity_pool_shares',
            liquidity_pool_id: 'abcdef1234567890abcdef',
            balance: '10.0000000',
          },
        ],
      });
      await balanceCommand.parseAsync(['node', 'balance', account, '--json']);
      const success = lastJson(logSpy) as Record<string, unknown>;
      expectValid('balance', success);

      state.horizonAccountMock.mockRejectedValueOnce({ response: { status: 404 } });
      await balanceCommand.parseAsync(['node', 'balance', account, '--json']);
      expectValid('balance', lastJson(errorSpy));

      errorSpy.mockClear();
      await balanceCommand.parseAsync(['node', 'balance', 'NOT_A_KEY', '--json']);
      expectValid('balance', lastJson(errorSpy));

      expectInvalid('balance', { account, network: 'testnet' });
      expectInvalid('balance', { ...success, balances: {} });
      expectInvalid('balance', { ...success, network: 123 });
      expectInvalid('balance', { ...success, unexpected: true });
      expectInvalid('balance', {
        ...success,
        balances: [{ asset_type: 'native', balance: 100 }],
      });
      expectInvalid('balance', { ...success, account: 'not-a-public-key' });
      expectInvalid('balance', { error: 'boom', hint: 'nope' });
    });

    it('validates --all-networks --json output and rejects schema drift', async () => {
      // Requests start in network order: testnet, mainnet, futurenet.
      state.horizonAccountMock
        .mockResolvedValueOnce({ balances: [{ asset_type: 'native', balance: '100.0000000' }] })
        .mockRejectedValueOnce({ response: { status: 404 } })
        .mockRejectedValueOnce(
          Object.assign(new Error('Request failed with status code 504'), {
            response: { status: 504 },
          }),
        );
      await balanceCommand.parseAsync(['node', 'balance', account, '--all-networks', '--json']);
      const comparison = lastJson(logSpy) as { account: string; networks: unknown[] };
      expect(comparison.networks).toHaveLength(3);
      expectValid('balance', comparison);

      state.horizonAccountMock.mockRejectedValue(new Error(''));
      await balanceCommand.parseAsync(['node', 'balance', account, '--all-networks', '--json']);
      const allFailed = lastJson(logSpy);
      expectValid('balance', allFailed);
      state.horizonAccountMock.mockReset();

      const [funded, notFunded, failed] = comparison.networks;
      expectInvalid('balance', { account, networks: {} });
      expectInvalid('balance', { ...comparison, network: 'testnet' });
      expectInvalid('balance', { account, networks: [{ network: 'testnet', status: 'unknown' }] });
      expectInvalid('balance', {
        account,
        networks: [{ ...(notFunded as object), network: 'local' }],
      });
      expectInvalid('balance', { account, networks: [{ network: 'mainnet', status: 'funded' }] });
      expectInvalid('balance', { account, networks: [{ ...(funded as object), error: 'boom' }] });
      expectInvalid('balance', {
        account,
        networks: [{ ...(failed as object), error: '' }],
      });
      expectInvalid('balance', { account, networks: [{ network: 'futurenet', status: 'error' }] });
    });
  });

  describe('submit', () => {
    it('validates success (ledger number and null), result-code errors, and guard errors', async () => {
      const testnetXdr = makeSignedXdr(Networks.TESTNET);

      state.horizonSubmitMock.mockResolvedValueOnce({ hash: 'jsonhash', ledger: 9 });
      await submitCommand.parseAsync(['node', 'submit', testnetXdr, '--json']);
      const success = lastJson(logSpy) as Record<string, unknown>;
      expectValid('submit', success);

      state.horizonSubmitMock.mockResolvedValueOnce({ hash: 'noledger' });
      await submitCommand.parseAsync(['node', 'submit', testnetXdr, '--json']);
      expectValid('submit', lastJson(logSpy));

      state.horizonSubmitMock.mockRejectedValueOnce({
        response: {
          status: 400,
          data: {
            detail: 'tx failed',
            extras: { result_codes: { transaction: 'tx_failed', operations: ['op_no_trust'] } },
          },
        },
      });
      await submitCommand.parseAsync(['node', 'submit', testnetXdr, '--json']);
      const failure = lastJson(errorSpy) as Record<string, unknown>;
      expectValid('submit', failure);

      errorSpy.mockClear();
      await submitCommand.parseAsync(['node', 'submit', '--json']);
      expectValid('submit', lastJson(errorSpy));

      state.config = { network: 'mainnet' };
      const mainnetXdr = makeSignedXdr(Networks.PUBLIC);
      errorSpy.mockClear();
      await submitCommand.parseAsync(['node', 'submit', mainnetXdr, '--json']);
      expectValid('submit', lastJson(errorSpy));

      expectInvalid('submit', { hash: 'jsonhash', ledger: 9 });
      expectInvalid('submit', { ...success, ledger: '9' });
      expectInvalid('submit', { ...success, hash: '' });
      expectInvalid('submit', { ...success, unexpected: true });
      expectInvalid('submit', { error: 'boom' });
      expectInvalid('submit', { error: 'boom', hint: [], resultCodes: 'tx_failed' });
    });
  });
});
