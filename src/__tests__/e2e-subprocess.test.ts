import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Networks, StrKey } from '@stellar/stellar-sdk';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FIXTURE_ACCOUNT_ID, createSignedTransactionEnvelopeXdr } from '../testing/fixtures.js';
import { startMockServers, type MockServers } from '../testing/mock-servers.js';

const TEST_TIMEOUT_MS = 30000;
const projectRoot = process.cwd();
const distEntry = join(projectRoot, 'dist', 'index.js');
const sourceEntry = join(projectRoot, 'src', 'index.ts');
const tsxCli = join(projectRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], homeDir: string): Promise<CliResult> {
  const useDist = existsSync(distEntry);
  const commandArgs = useDist ? [distEntry, ...args] : [tsxCli, sourceEntry, ...args];
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    CI: 'true',
    NO_COLOR: '1',
  };
  delete env.VITEST;

  return new Promise((resolve) => {
    execFile(
      process.execPath,
      commandArgs,
      { cwd: homeDir, env, encoding: 'utf8', timeout: 25000, windowsHide: true },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        resolve({
          code: typeof error.code === 'number' ? error.code : 1,
          stdout,
          stderr,
        });
      },
    );
  });
}

describe('e2e CLI subprocess', () => {
  let tempHome: string;
  let servers: MockServers;

  beforeAll(async () => {
    tempHome = mkdtempSync(join(tmpdir(), 'loom-e2e-'));
    servers = await startMockServers();
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    await servers?.close();
    if (tempHome) {
      rmSync(tempHome, { recursive: true, force: true });
    }
  }, TEST_TIMEOUT_MS);

  it(
    'prints --version and --help on stdout with exit code 0',
    async () => {
      const version = await runCli(['--version'], tempHome);
      expect(version.code).toBe(0);
      expect(version.stdout.trim()).toBe('1.0.0');
      expect(version.stderr).toBe('');

      const help = await runCli(['--help'], tempHome);
      expect(help.code).toBe(0);
      expect(help.stdout).toContain('Usage: loom');
      expect(help.stdout).toContain('soroban-invoke');
      expect(help.stderr).toBe('');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'generates accounts with clean --json stdout and rejects invalid input non-zero',
    async () => {
      const generated = await runCli(['account', 'generate', '--json'], tempHome);
      expect(generated.code).toBe(0);
      expect(generated.stderr).toBe('');
      const keypair = JSON.parse(generated.stdout) as { publicKey: string; secretKey: string };
      expect(keypair.publicKey).toMatch(/^G/);
      expect(keypair.secretKey).toMatch(/^S/);

      const revealed = await runCli(['account', 'generate', '--reveal-secret'], tempHome);
      expect(revealed.code).toBe(0);
      expect(revealed.stdout).toContain('Secret Key: S');

      const mainnet = await runCli(['account', 'create', '-n', 'mainnet'], tempHome);
      expect(mainnet.code).toBe(2);
      expect(mainnet.stdout).toBe('');
      expect(mainnet.stderr).toContain('not available on "mainnet"');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'persists config in an isolated HOME and validates endpoint URLs',
    async () => {
      const setNetwork = await runCli(['config', 'set', 'network', 'testnet'], tempHome);
      expect(setNetwork.code).toBe(0);
      expect(setNetwork.stdout.trim()).toBe('Set network = testnet');

      const getNetwork = await runCli(['config', 'get', 'network'], tempHome);
      expect(getNetwork.code).toBe(0);
      expect(getNetwork.stdout.trim()).toBe('testnet');

      const validUrl = await runCli(
        ['config', 'set', 'rpcUrl', 'https://rpc.example.com'],
        tempHome,
      );
      expect(validUrl.code).toBe(0);

      const remoteHttp = await runCli(
        ['config', 'set', 'rpcUrl', 'http://rpc.example.com'],
        tempHome,
      );
      expect(remoteHttp.code).toBe(2);
      expect(remoteHttp.stdout).toBe('');
      expect(remoteHttp.stderr).toContain('Invalid configuration');

      const localhostBlocked = await runCli(
        ['config', 'set', 'rpcUrl', 'http://localhost:8000'],
        tempHome,
      );
      expect(localhostBlocked.code).toBe(2);

      const localhostAllowed = await runCli(
        ['config', 'set', 'rpcUrl', 'http://localhost:8000', '--allow-http'],
        tempHome,
      );
      expect(localhostAllowed.code).toBe(0);

      const getUrl = await runCli(['config', 'get', 'rpcUrl'], tempHome);
      expect(getUrl.stdout.trim()).toBe('http://localhost:8000');

      const badNetwork = await runCli(['config', 'set', 'network', 'bogus'], tempHome);
      expect(badNetwork.code).toBe(2);
      expect(badNetwork.stderr).toContain('Invalid network "bogus"');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'decodes XDR as pipeable JSON and returns validation exit code 2 on bad input',
    async () => {
      const validXdr = createSignedTransactionEnvelopeXdr({
        networkPassphrase: Networks.TESTNET,
      });
      const decoded = await runCli(['xdr', 'decode', validXdr, '--json'], tempHome);
      expect(decoded.code).toBe(0);
      expect(decoded.stderr).toBe('');
      expect(decoded.stdout.trim()).not.toContain('\n');
      expect(() => JSON.parse(decoded.stdout)).not.toThrow();

      const invalid = await runCli(['xdr', 'decode', 'not-valid-xdr!!!'], tempHome);
      expect(invalid.code).toBe(2);
      expect(invalid.stdout).toBe('');
      expect(invalid.stderr).toContain('Failed to decode XDR as TransactionEnvelope:');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'simulates a contract against the local mock RPC and enforces --allow-http',
    async () => {
      const contractId = StrKey.encodeContract(Buffer.alloc(32, 3));
      const success = await runCli(
        [
          'soroban-invoke',
          contractId,
          'balance',
          '--rpc-url',
          servers.rpcUrl,
          '--allow-http',
          '--json',
        ],
        tempHome,
      );
      expect(success.code).toBe(0);
      expect(success.stderr).toBe('');
      const payload = JSON.parse(success.stdout) as {
        contractId: string;
        method: string;
        returnValue: string;
      };
      expect(payload.contractId).toBe(contractId);
      expect(payload.method).toBe('balance');
      expect(payload.returnValue).toBe('42');
      expect(servers.requests.some((request) => request.body.includes('simulateTransaction'))).toBe(
        true,
      );

      const blocked = await runCli(
        ['soroban-invoke', contractId, 'balance', '--rpc-url', servers.rpcUrl, '--json'],
        tempHome,
      );
      expect(blocked.code).toBe(2);
      expect(blocked.stdout).toBe('');
      expect(blocked.stderr).toContain('--allow-http');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'pipes balance JSON from the local mock Horizon and returns JSON errors on stderr',
    async () => {
      const success = await runCli(
        [
          'balance',
          FIXTURE_ACCOUNT_ID,
          '--horizon-url',
          servers.horizonUrl,
          '--allow-http',
          '--json',
        ],
        tempHome,
      );
      expect(success.code).toBe(0);
      expect(success.stderr).toBe('');
      const payload = JSON.parse(success.stdout) as {
        account: string;
        network: string;
        balances: Array<{ asset_type: string }>;
      };
      expect(payload.account).toBe(FIXTURE_ACCOUNT_ID);
      expect(payload.network).toBe('testnet');
      expect(payload.balances[0].asset_type).toBe('native');
      expect(servers.requests.some((request) => request.path.startsWith('/accounts/'))).toBe(true);

      const invalid = await runCli(['balance', 'NOT_A_KEY', '--json'], tempHome);
      expect(invalid.code).toBe(2);
      expect(invalid.stdout).toBe('');
      const errorPayload = JSON.parse(invalid.stderr) as { error: string };
      expect(errorPayload.error).toContain('Invalid Stellar public key');
    },
    TEST_TIMEOUT_MS,
  );
});
