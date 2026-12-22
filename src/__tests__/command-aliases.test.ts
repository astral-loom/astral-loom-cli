import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
} from '@stellar/stellar-sdk';

/**
 * Every alias must behave exactly like its full command name: same help and
 * option parsing, same saved-config network resolution, same output and exit
 * code. Each test runs the full command and its alias through createProgram()
 * with the same saved config and mocked network responses, then compares.
 */

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  horizonUrls: [] as string[],
  rpcUrls: [] as string[],
  horizonAccountMock: vi.fn(),
  horizonSubmitMock: vi.fn(),
  rpcSimulateMock: vi.fn(),
}));

vi.mock('../commands/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../commands/config.js')>()),
  readConfig: () => state.config,
}));

vi.mock('@stellar/stellar-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stellar/stellar-sdk')>();
  return {
    ...actual,
    Horizon: {
      ...actual.Horizon,
      Server: class MockHorizonServer {
        constructor(url: string) {
          state.horizonUrls.push(url);
        }
        accounts() {
          return { accountId: () => ({ call: state.horizonAccountMock }) };
        }
        submitTransaction(tx: unknown) {
          return state.horizonSubmitMock(tx);
        }
      },
    },
    rpc: {
      ...actual.rpc,
      Server: class MockRpcServer {
        constructor(url: string) {
          state.rpcUrls.push(url);
        }
        simulateTransaction(tx: unknown) {
          return state.rpcSimulateMock(tx);
        }
      },
    },
  };
});

import { createProgram } from '../index.js';

const account = Keypair.random().publicKey();
const contractId = StrKey.encodeContract(Buffer.alloc(32, 7));

function signedTestnetXdr(): string {
  const source = Keypair.random();
  const tx = new TransactionBuilder(new Account(source.publicKey(), '1'), {
    fee: '100',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.payment({
        destination: Keypair.random().publicKey(),
        asset: Asset.native(),
        amount: '1',
      }),
    )
    .setTimeout(30)
    .build();
  tx.sign(source);
  return tx.toXDR();
}

describe('command aliases', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  /** Run `loom <args>` and capture everything observable about the run. */
  async function run(...args: string[]) {
    logSpy.mockClear();
    errorSpy.mockClear();
    state.horizonUrls = [];
    state.rpcUrls = [];
    process.exitCode = undefined;
    await createProgram().parseAsync(['node', 'loom', ...args]);
    const text = (spy: ReturnType<typeof vi.spyOn>) =>
      spy.mock.calls.map((call: unknown[]) => call.map(String).join(' ')).join('\n');
    return {
      stdout: text(logSpy),
      stderr: text(errorSpy),
      exitCode: process.exitCode,
      horizonUrls: [...state.horizonUrls],
      rpcUrls: [...state.rpcUrls],
    };
  }

  /** Capture `loom <args> --help`, which Commander prints before exiting 0. */
  async function help(...args: string[]): Promise<string> {
    let out = '';
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      out += String(chunk);
      return true;
    });
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as never);
    await expect(createProgram().parseAsync(['node', 'loom', ...args, '--help'])).rejects.toThrow(
      'process.exit(0)',
    );
    write.mockRestore();
    return out;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    state.config = {};
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it.each([
    ['acc', 'account'],
    ['bal', 'balance'],
    ['sub', 'submit'],
    ['invoke', 'soroban-invoke'],
    ['inv', 'soroban-invoke'],
    ['cfg', 'config'],
  ])('loom %s --help prints the same help as loom %s', async (alias, name) => {
    const aliasHelp = await help(alias);
    expect(aliasHelp).toContain(`Usage: loom ${name}|`);
    expect(aliasHelp).toBe(await help(name));
  });

  it('bal runs balance with the same options and saved network', async () => {
    state.config = { network: 'mainnet' };
    state.horizonAccountMock.mockResolvedValue({
      balances: [{ asset_type: 'native', balance: '100.0000000' }],
    });

    const viaAlias = await run('bal', account);
    expect(viaAlias).toEqual(await run('balance', account));
    expect(viaAlias.horizonUrls).toEqual(['https://horizon.stellar.org']);
    expect(viaAlias.stdout).toContain('Querying mainnet');

    const jsonViaAlias = await run('bal', account, '-n', 'futurenet', '--json');
    expect(jsonViaAlias).toEqual(await run('balance', account, '-n', 'futurenet', '--json'));
    expect(jsonViaAlias.horizonUrls).toEqual(['https://horizon-futurenet.stellar.org']);
    expect(JSON.parse(jsonViaAlias.stdout).network).toBe('futurenet');

    expect(await run('bal', account, '--all-networks')).toEqual(
      await run('balance', account, '--all-networks'),
    );
  });

  it('invoke and inv run soroban-invoke with the same saved network and RPC URL', async () => {
    state.config = { network: 'futurenet', rpcUrl: 'https://rpc.example.test' };
    state.rpcSimulateMock.mockResolvedValue({
      id: 'ok',
      latestLedger: 500,
      minResourceFee: '321',
      transactionData: {},
      result: { retval: nativeToScVal(42n, { type: 'i128' }), auth: [] },
    });

    const full = await run('soroban-invoke', contractId, 'balance', '--json');
    expect(full.rpcUrls).toEqual(['https://rpc.example.test']);
    expect(JSON.parse(full.stdout)).toMatchObject({ network: 'futurenet', returnValue: '42' });
    expect(await run('invoke', contractId, 'balance', '--json')).toEqual(full);
    expect(await run('inv', contractId, 'balance', '--json')).toEqual(full);

    const invalid = await run('inv', 'NOT_A_CONTRACT', 'balance');
    expect(invalid).toEqual(await run('soroban-invoke', 'NOT_A_CONTRACT', 'balance'));
    expect(invalid.exitCode).toBe(1);
  });

  it('sub runs submit with the same options and saved network', async () => {
    const envelope = signedTestnetXdr();
    state.config = { network: 'testnet' };
    state.horizonSubmitMock.mockResolvedValue({ hash: 'abc123', ledger: 7 });

    const viaAlias = await run('sub', envelope, '--json');
    expect(viaAlias).toEqual(await run('submit', envelope, '--json'));
    expect(viaAlias.horizonUrls).toEqual(['https://horizon-testnet.stellar.org']);
    expect(JSON.parse(viaAlias.stdout).hash).toBe('abc123');

    // A saved mainnet network triggers the same mainnet guard through the alias.
    state.config = { network: 'mainnet' };
    state.horizonSubmitMock.mockClear();
    const guarded = await run('sub', envelope, '--json');
    expect(guarded).toEqual(await run('submit', envelope, '--json'));
    expect(guarded.exitCode).toBe(1);
    expect(state.horizonSubmitMock).not.toHaveBeenCalled();
  });

  it('acc and cfg run the account and config subcommands', async () => {
    const generated = await run('acc', 'generate', '--json');
    const keypair = JSON.parse(generated.stdout) as { publicKey: string };
    expect(StrKey.isValidEd25519PublicKey(keypair.publicKey)).toBe(true);
    expect(generated.exitCode).toBeUndefined();

    expect(await run('cfg', 'list')).toEqual(await run('config', 'list'));
    const unknownKey = await run('cfg', 'get', 'not-a-key');
    expect(unknownKey).toEqual(await run('config', 'get', 'not-a-key'));
  });
});
