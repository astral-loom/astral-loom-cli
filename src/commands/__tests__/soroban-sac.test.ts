import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  Account,
  Asset,
  Keypair,
  Networks,
  SorobanDataBuilder,
  StrKey,
  nativeToScVal,
  rpc,
} from '@stellar/stellar-sdk';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  rpcUrl: '',
  account: null as unknown,
  contractDataMock: vi.fn(),
  simulateMock: vi.fn(),
  sendMock: vi.fn(),
  pollMock: vi.fn(),
}));

vi.mock('../config.js', () => ({ readConfig: () => state.config }));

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
        getContractData(...args: unknown[]) {
          return state.contractDataMock(...args);
        }
        getAccount() {
          return state.account;
        }
        simulateTransaction(tx: unknown) {
          return state.simulateMock(tx);
        }
        sendTransaction(tx: unknown) {
          return state.sendMock(tx);
        }
        pollTransaction(hash: string) {
          return state.pollMock(hash);
        }
      },
    },
  };
});

import { Command } from 'commander';
import { computeSacId, formatSacAsset, isSacDeployed, sorobanSacCommand } from '../soroban-sac.js';

// The real program attaches `sac` to the existing `soroban` group in program.ts.
const sorobanCommand = new Command('soroban').addCommand(sorobanSacCommand);

const KEYPAIR = Keypair.random();
const ISSUER = Keypair.random().publicKey();
const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 7));

function simSuccess() {
  return {
    id: 'sim-1',
    latestLedger: 100,
    minResourceFee: '25000',
    transactionData: new SorobanDataBuilder().setResourceFee(25000).build().toXDR('base64'),
    result: { auth: [], retval: nativeToScVal(CONTRACT, { type: 'address' }) },
    results: [{ auth: [], xdr: nativeToScVal(CONTRACT, { type: 'address' }).toXDR('base64') }],
  };
}

describe('SAC id helpers', () => {
  it('computes the exact, deterministic id for each network', () => {
    const asset = new Asset('USDC', ISSUER);
    for (const passphrase of [
      Networks.TESTNET,
      Networks.PUBLIC,
      'Test SDF Future Network ; October 2022',
    ]) {
      expect(computeSacId(asset, passphrase)).toBe(asset.contractId(passphrase));
      expect(computeSacId(asset, passphrase)).toBe(computeSacId(asset, passphrase));
    }
    // The same asset wraps to a different contract on each network.
    expect(computeSacId(asset, Networks.TESTNET)).not.toBe(computeSacId(asset, Networks.PUBLIC));
  });

  it('matches the well-known native testnet SAC', () => {
    expect(computeSacId(Asset.native(), Networks.TESTNET)).toBe(
      'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
    );
  });

  it('labels assets canonically', () => {
    expect(formatSacAsset(Asset.native())).toBe('native');
    expect(formatSacAsset(new Asset('USDC', ISSUER))).toBe(`USDC:${ISSUER}`);
  });
});

describe('isSacDeployed', () => {
  it('is true when the instance entry exists and false on a 404', async () => {
    const found = { getContractData: vi.fn().mockResolvedValue({}) };
    const missing = { getContractData: vi.fn().mockRejectedValue({ code: 404, message: 'x' }) };
    await expect(isSacDeployed(found, CONTRACT)).resolves.toBe(true);
    await expect(isSacDeployed(missing, CONTRACT)).resolves.toBe(false);
  });

  it('rethrows any other failure instead of guessing', async () => {
    const down = { getContractData: vi.fn().mockRejectedValue(new Error('rpc down')) };
    await expect(isSacDeployed(down, CONTRACT)).rejects.toThrow('rpc down');
    const odd = { getContractData: vi.fn().mockRejectedValue('boom') };
    await expect(isSacDeployed(odd, CONTRACT)).rejects.toBe('boom');
  });
});

describe('loom soroban sac', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  const out = () =>
    logSpy.mock.calls.map((call: unknown[]) => call.map(String).join(' ')).join('\n');
  const err = () =>
    errorSpy.mock.calls.map((call: unknown[]) => call.map(String).join(' ')).join('\n');
  const run = (...args: string[]) => sorobanCommand.parseAsync(['node', 'loom', 'sac', ...args]);
  const runPath = (...args: string[]) =>
    sorobanCommand.parseAsync(['node', 'soroban', 'sac', ...args]);

  beforeEach(() => {
    for (const sub of sorobanSacCommand.commands) {
      for (const option of sub.options) {
        sub.setOptionValueWithSource(option.attributeName(), undefined, 'default');
      }
    }
    vi.clearAllMocks();
    state.config = {};
    state.rpcUrl = '';
    state.account = new Account(KEYPAIR.publicKey(), '1');
    state.contractDataMock.mockReset();
    state.simulateMock.mockReset();
    state.sendMock.mockReset();
    state.pollMock.mockReset();
    delete process.env.LOOM_SECRET_KEY;
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  describe('id', () => {
    it('prints the contract id offline', async () => {
      await runPath('id', '--asset', `USDC:${ISSUER}`, '-n', 'testnet');
      expect(out()).toBe(new Asset('USDC', ISSUER).contractId(Networks.TESTNET));
      expect(state.contractDataMock).not.toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
    });

    it('supports native and --json across testnet, mainnet and futurenet', async () => {
      for (const [network, passphrase] of [
        ['testnet', Networks.TESTNET],
        ['mainnet', Networks.PUBLIC],
        ['futurenet', 'Test SDF Future Network ; October 2022'],
      ] as const) {
        logSpy.mockClear();
        await run('id', '--asset', 'native', '-n', network, '--json');
        // The passphrase is not printed: `network` already identifies it, and a
        // field with that name is flagged by CodeQL as clear-text logging.
        expect(JSON.parse(out())).toEqual({
          asset: 'native',
          network,
          contractId: Asset.native().contractId(passphrase),
        });
      }
    });

    it('uses the configured network when -n is not passed', async () => {
      state.config = { network: 'mainnet' };
      await run('id', '--asset', 'native', '--json');
      expect(JSON.parse(out()).network).toBe('mainnet');
    });

    it('falls back to testnet with no config and no flag', async () => {
      await run('id', '--asset', 'native', '--json');
      expect(JSON.parse(out()).network).toBe('testnet');
    });

    it('rejects a missing asset', async () => {
      await run('id');
      expect(process.exitCode).toBe(1);
      expect(err()).toContain('Missing --asset');
    });

    it.each([
      ['an asset code over 12 characters', `ABCDEFGHIJKLM:${ISSUER}`],
      ['an invalid issuer', 'USDC:GNOTAKEY'],
      ['a non-alphanumeric code', `US-DC:${ISSUER}`],
      ['no issuer', 'USDC'],
    ])('rejects %s with a clear error', async (_name, asset) => {
      await run('id', '--asset', asset, '--json');
      expect(process.exitCode).toBe(1);
      expect(JSON.parse(err()).error).toBeTruthy();
    });

    it('prints plain errors without --json', async () => {
      await run('id', '--asset', 'USDC:bad');
      expect(process.exitCode).toBe(1);
      expect(err()).toContain('❌');
    });
  });

  describe('deploy', () => {
    const base = ['deploy', '--asset', `USDC:${ISSUER}`, '--source', KEYPAIR.secret()];

    it('does not submit anything when the SAC is already deployed', async () => {
      state.contractDataMock.mockResolvedValue({});
      await run(...base, '--json');

      expect(JSON.parse(out())).toMatchObject({
        status: 'already-deployed',
        contractId: new Asset('USDC', ISSUER).contractId(Networks.TESTNET),
      });
      expect(state.simulateMock).not.toHaveBeenCalled();
      expect(state.sendMock).not.toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
    });

    it('prints a human message when already deployed', async () => {
      state.contractDataMock.mockResolvedValue({});
      await run('deploy', '--asset', 'native');
      expect(out()).toContain('already deployed');
      expect(state.sendMock).not.toHaveBeenCalled();
    });

    it('simulates, signs, submits and polls when it is not deployed yet', async () => {
      state.contractDataMock.mockRejectedValue({ code: 404, message: 'not found' });
      state.simulateMock.mockResolvedValue(simSuccess());
      state.sendMock.mockResolvedValue({ status: 'PENDING', hash: 'abc123' });
      state.pollMock.mockResolvedValue({
        status: rpc.Api.GetTransactionStatus.SUCCESS,
        ledger: 555,
      });

      await run(...base, '--json');

      expect(JSON.parse(out())).toMatchObject({
        status: 'deployed',
        hash: 'abc123',
        ledger: 555,
        network: 'testnet',
      });
      expect(state.sendMock).toHaveBeenCalledTimes(1);
      expect(process.exitCode).toBeUndefined();
    });

    it('prints a human summary on success and honours --rpc-url and LOOM_SECRET_KEY', async () => {
      process.env.LOOM_SECRET_KEY = KEYPAIR.secret();
      state.contractDataMock.mockRejectedValue({ code: 404 });
      state.simulateMock.mockResolvedValue(simSuccess());
      state.sendMock.mockResolvedValue({ status: 'PENDING', hash: 'h1' });
      state.pollMock.mockResolvedValue({ status: rpc.Api.GetTransactionStatus.SUCCESS });

      await run('deploy', '--asset', 'native', '--rpc-url', 'http://localhost:8000');

      expect(state.rpcUrl).toBe('http://localhost:8000');
      expect(out()).toContain('Deployed the native SAC');
      expect(out()).toContain('h1');
    });

    it('requires a source secret', async () => {
      state.contractDataMock.mockRejectedValue({ code: 404 });
      await run('deploy', '--asset', 'native', '--json');
      expect(process.exitCode).toBe(1);
      expect(JSON.parse(err()).error).toContain('Missing source secret');
      expect(state.sendMock).not.toHaveBeenCalled();
    });

    it('rejects an invalid source secret without echoing it', async () => {
      state.contractDataMock.mockRejectedValue({ code: 404 });
      await run('deploy', '--asset', 'native', '--source', 'not-a-secret');
      expect(process.exitCode).toBe(1);
      expect(err()).toContain('Invalid source secret');
      expect(err()).not.toContain('not-a-secret');
    });

    it('stops on a simulation error', async () => {
      state.contractDataMock.mockRejectedValue({ code: 404 });
      state.simulateMock.mockResolvedValue({ id: 's', latestLedger: 1, error: 'bad footprint' });
      await run(...base);
      expect(process.exitCode).toBe(1);
      expect(err()).toContain('Simulation failed: bad footprint');
      expect(state.sendMock).not.toHaveBeenCalled();
    });

    it('stops when the simulation is neither an error nor a success', async () => {
      state.contractDataMock.mockRejectedValue({ code: 404 });
      state.simulateMock.mockResolvedValue({ id: 's', latestLedger: 1, result: undefined });
      await run(...base, '--json');
      expect(process.exitCode).toBe(1);
      expect(JSON.parse(err()).error).toContain('Simulation did not return');
    });

    it('reports a rejected submission', async () => {
      state.contractDataMock.mockRejectedValue({ code: 404 });
      state.simulateMock.mockResolvedValue(simSuccess());
      state.sendMock.mockResolvedValue({ status: 'ERROR', hash: 'bad1' });
      await run(...base);
      expect(process.exitCode).toBe(1);
      expect(err()).toContain('bad1');
    });

    it('reports a rejected submission as JSON', async () => {
      state.contractDataMock.mockRejectedValue({ code: 404 });
      state.simulateMock.mockResolvedValue(simSuccess());
      state.sendMock.mockResolvedValue({ status: 'ERROR', hash: 'bad2' });
      await run(...base, '--json');
      expect(process.exitCode).toBe(1);
      expect(JSON.parse(err()).error).toContain('bad2');
    });

    it('reports a transaction that did not succeed', async () => {
      state.contractDataMock.mockRejectedValue({ code: 404 });
      state.simulateMock.mockResolvedValue(simSuccess());
      state.sendMock.mockResolvedValue({ status: 'PENDING', hash: 'h9' });
      state.pollMock.mockResolvedValue({ status: rpc.Api.GetTransactionStatus.FAILED });
      await run(...base);
      expect(process.exitCode).toBe(1);
      expect(err()).toContain('did not succeed');
    });

    it('never submits when the existence check fails for another reason', async () => {
      state.contractDataMock.mockRejectedValue(new Error('rpc down'));
      await run(...base);
      expect(process.exitCode).toBe(1);
      expect(err()).toContain('rpc down');
      expect(state.simulateMock).not.toHaveBeenCalled();
      expect(state.sendMock).not.toHaveBeenCalled();
    });

    it('reports unexpected failures as JSON', async () => {
      state.contractDataMock.mockRejectedValue(new Error('rpc down'));
      await run(...base, '--json');
      expect(process.exitCode).toBe(1);
      expect(JSON.parse(err()).error).toContain('rpc down');
    });

    it('rejects a missing or invalid asset before touching the network', async () => {
      await run('deploy', '--source', KEYPAIR.secret());
      expect(process.exitCode).toBe(1);
      expect(err()).toContain('Missing --asset');
      expect(state.contractDataMock).not.toHaveBeenCalled();
    });

    it('uses the configured source, network and rpc url', async () => {
      state.config = {
        source: KEYPAIR.secret(),
        network: 'futurenet',
        rpcUrl: 'https://rpc.example',
      };
      state.contractDataMock.mockResolvedValue({});
      await run('deploy', '--asset', 'native', '--json');
      expect(state.rpcUrl).toBe('https://rpc.example');
      expect(JSON.parse(out()).network).toBe('futurenet');
    });
  });
});
