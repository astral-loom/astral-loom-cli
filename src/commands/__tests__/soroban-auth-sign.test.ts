import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Address,
  authorizeInvocation,
  checkAuthEntryReadiness,
  inspectAuthEntry,
  Keypair,
  Networks,
  StrKey,
  xdr,
} from '@stellar/stellar-sdk';
import {
  createSorobanAuthSignCommand,
  decodeAuthorizationEntry,
  summarizeAuthorizationInvocation,
  resolveExpirationLedger,
} from '../soroban-auth-sign.js';

const signer = Keypair.random();
const contractId = StrKey.encodeContract(Buffer.alloc(32, 7));

async function makeEntry(): Promise<xdr.SorobanAuthorizationEntry> {
  const invocation = new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(contractId).toScAddress(),
        functionName: 'withdraw',
        args: [xdr.ScVal.scvU32(3)],
      }),
    ),
    subInvocations: [],
  });
  return authorizeInvocation({
    invocation,
    networkPassphrase: Networks.TESTNET,
    signer,
    validUntilLedgerSeq: 100,
  });
}

describe('soroban-auth-sign helpers', () => {
  it('decodes valid base64 XDR and rejects malformed encodings and XDR', async () => {
    const entry = await makeEntry();
    const encoded = entry.toXDR('base64');
    expect(decodeAuthorizationEntry(encoded).toXDR('base64')).toBe(encoded);
    expect(() => decodeAuthorizationEntry('')).toThrow(/valid base64 XDR/);
    expect(() => decodeAuthorizationEntry('not base64!')).toThrow(/valid base64 XDR/);
    expect(() => decodeAuthorizationEntry('AAAA')).toThrow(/Invalid SorobanAuthorizationEntry XDR/);
  });

  it('summarizes nested contract calls', async () => {
    const entry = await makeEntry();
    const summary = summarizeAuthorizationInvocation(entry.rootInvocation);
    expect(summary).toMatchObject({
      type: 'contract_call',
      contractId,
      method: 'withdraw',
      subInvocations: [],
    });
  });

  it('resolves explicit expiration and defaults to latest ledger plus 100', async () => {
    await expect(resolveExpirationLedger('250', false, 'unused')).resolves.toBe(250);
    const getLatestLedger = vi.fn().mockResolvedValue(900);
    await expect(
      resolveExpirationLedger(undefined, false, 'https://rpc.example', getLatestLedger),
    ).resolves.toBe(1000);
    expect(getLatestLedger).toHaveBeenCalledWith('https://rpc.example');
  });

  it('rejects expiration ledgers outside the uint32 ledger range', async () => {
    await expect(resolveExpirationLedger('4294967296', false, 'unused')).rejects.toThrow(
      /positive safe integer/,
    );
    await expect(
      resolveExpirationLedger(undefined, false, 'unused', async () => 4294967200),
    ).rejects.toThrow(/invalid latest ledger/);
  });

  it('rejects invalid expiration and requires one in offline mode', async () => {
    await expect(resolveExpirationLedger('1.5', false, 'unused')).rejects.toThrow(
      /positive safe integer/,
    );
    await expect(resolveExpirationLedger('0', false, 'unused')).rejects.toThrow(
      /positive safe integer/,
    );
    await expect(resolveExpirationLedger(undefined, true, 'unused')).rejects.toThrow(
      /required when --offline/,
    );
    await expect(
      resolveExpirationLedger(undefined, false, 'unused', async () => Number.NaN),
    ).rejects.toThrow(/invalid latest ledger/);
  });
});

describe('soroban-auth-sign command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('signs an entry and prints JSON with the invocation summary', async () => {
    const entry = await makeEntry();
    const command = createSorobanAuthSignCommand({
      getLatestLedger: async () => 500,
    });

    await command.parseAsync([
      'node',
      'soroban-auth-sign',
      entry.toXDR('base64'),
      '--secret',
      signer.secret(),
      '--json',
    ]);

    const output = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(output).toMatchObject({
      network: 'testnet',
      signer: signer.publicKey(),
      expirationLedger: 600,
      invocation: { type: 'contract_call', contractId, method: 'withdraw' },
    });
    const signed = xdr.SorobanAuthorizationEntry.fromXDR(output.signedXdr, 'base64');
    expect(inspectAuthEntry(signed).signers[0].signatures?.[0].publicKey).toBe(signer.publicKey());
    expect(checkAuthEntryReadiness(signed, 500).ready).toBe(true);
    expect(String(logSpy.mock.calls[0][0])).not.toContain(signer.secret());
    expect(process.exitCode).toBeUndefined();
  });

  it('reads XDR from a file and resolves a named signer from the keystore', async () => {
    const entry = await makeEntry();
    const signEntry = vi.fn().mockResolvedValue(entry);
    const command = createSorobanAuthSignCommand({
      readFile: (path) => {
        expect(path).toBe('entry.xdr');
        return entry.toXDR('base64');
      },
      getSecret: (name, passphrase) => {
        expect(name).toBe('alice');
        expect(passphrase).toBe('keystore-passphrase');
        return signer.secret();
      },
      env: { LOOM_TEST_PASSWORD: 'keystore-passphrase' },
      signEntry,
      summarizeInvocation: () => ({ type: 'execute', args: {}, subInvocations: [] }),
    });

    await command.parseAsync([
      'node',
      'soroban-auth-sign',
      '--file',
      'entry.xdr',
      '--signer',
      'alice',
      '--password-env',
      'LOOM_TEST_PASSWORD',
      '--offline',
      '--expiration-ledger',
      '700',
    ]);

    expect(signEntry).toHaveBeenCalledWith(entry, expect.any(Keypair), 700, Networks.TESTNET);
    expect(logSpy.mock.calls.join(' ')).toContain('Signed authorization entry XDR');
    expect(process.exitCode).toBeUndefined();
  });

  it('rejects invalid XDR, missing offline expiration, and ambiguous arguments', async () => {
    const invalid = createSorobanAuthSignCommand();
    await invalid.parseAsync([
      'node',
      'soroban-auth-sign',
      'bad-xdr',
      '--secret',
      signer.secret(),
      '--offline',
      '--expiration-ledger',
      '100',
    ]);
    expect(errorSpy).toHaveBeenCalledWith('❌ Error:', expect.stringMatching(/valid base64 XDR/));
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    const missingExpiration = createSorobanAuthSignCommand();
    const entry = await makeEntry();
    await missingExpiration.parseAsync([
      'node',
      'soroban-auth-sign',
      entry.toXDR('base64'),
      '--secret',
      signer.secret(),
      '--offline',
    ]);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Error:',
      expect.stringMatching(/required when --offline/),
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await createSorobanAuthSignCommand().parseAsync([
      'node',
      'soroban-auth-sign',
      entry.toXDR('base64'),
      '--secret',
      signer.secret(),
      '--signer',
      'alice',
    ]);
    expect(errorSpy).toHaveBeenCalledWith('❌ Error:', expect.stringMatching(/exactly one signer/));
    expect(process.exitCode).toBe(1);
  });

  it('rejects source-account entries that do not require a separate auth signature', async () => {
    const sourceEntry = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation: (await makeEntry()).rootInvocation,
    });
    await createSorobanAuthSignCommand().parseAsync([
      'node',
      'soroban-auth-sign',
      sourceEntry.toXDR('base64'),
      '--secret',
      signer.secret(),
      '--offline',
      '--expiration-ledger',
      '100',
    ]);
    expect(errorSpy.mock.calls.join(' ')).toContain('Source-account authorization entries');
    expect(process.exitCode).toBe(1);
  });

  it('rejects absent signer and invalid secret without exposing secret material', async () => {
    const entry = await makeEntry();
    await createSorobanAuthSignCommand().parseAsync([
      'node',
      'soroban-auth-sign',
      entry.toXDR('base64'),
      '--offline',
      '--expiration-ledger',
      '100',
    ]);
    expect(errorSpy).toHaveBeenCalledWith('❌ Error:', expect.stringMatching(/exactly one signer/));

    process.exitCode = undefined;
    errorSpy.mockClear();
    const invalidSecret = 'SINVALIDSECRET';
    await createSorobanAuthSignCommand().parseAsync([
      'node',
      'soroban-auth-sign',
      entry.toXDR('base64'),
      '--secret',
      invalidSecret,
      '--offline',
      '--expiration-ledger',
      '100',
    ]);
    expect(errorSpy).toHaveBeenCalledWith('❌ Error:', 'Invalid signer secret key.');
    expect(errorSpy.mock.calls.join(' ')).not.toContain(invalidSecret);
    expect(process.exitCode).toBe(1);
  });

  it('validates input-source and password option combinations', async () => {
    const entry = await makeEntry();
    const encoded = entry.toXDR('base64');
    const cases: Array<[string[], string]> = [
      [
        ['node', 'soroban-auth-sign', '--secret', signer.secret()],
        'Provide exactly one entry XDR argument or --file',
      ],
      [
        ['node', 'soroban-auth-sign', encoded, '--file', 'entry.xdr', '--secret', signer.secret()],
        'Provide exactly one entry XDR argument or --file',
      ],
      [
        [
          'node',
          'soroban-auth-sign',
          encoded,
          '--secret',
          signer.secret(),
          '--password-env',
          'PASS',
        ],
        '--password-env can only be used with --signer',
      ],
    ];

    for (const [args, expectedMessage] of cases) {
      process.exitCode = undefined;
      errorSpy.mockClear();
      await createSorobanAuthSignCommand().parseAsync(args);
      expect(process.exitCode).toBe(1);
      expect(errorSpy.mock.calls.flat().map(String).join(' ')).toContain(expectedMessage);
    }
  });

  it('uses saved network configuration and custom RPC URL', async () => {
    const entry = await makeEntry();
    const signEntry = vi.fn().mockResolvedValue(entry);
    const getLatestLedger = vi.fn().mockResolvedValue(400);
    const command = createSorobanAuthSignCommand({
      getConfig: () => ({ network: 'mainnet', rpcUrl: 'https://saved.example' }),
      getLatestLedger,
      signEntry,
      summarizeInvocation: () => ({ type: 'execute', args: {}, subInvocations: [] }),
    });
    await command.parseAsync([
      'node',
      'soroban-auth-sign',
      entry.toXDR('base64'),
      '--secret',
      signer.secret(),
      '--rpc-url',
      'https://custom.example',
      '--json',
    ]);
    expect(getLatestLedger).toHaveBeenCalledWith('https://custom.example');
    expect(signEntry).toHaveBeenCalledWith(entry, expect.any(Keypair), 500, Networks.PUBLIC);
    expect(JSON.parse(String(logSpy.mock.calls[0][0])).network).toBe('mainnet');
  });

  it('reports keystore, network, file, and signing errors without exposing secrets', async () => {
    const entry = await makeEntry();
    const encoded = entry.toXDR('base64');

    await createSorobanAuthSignCommand({
      readFile: () => {
        throw new Error('file unavailable');
      },
    }).parseAsync([
      'node',
      'soroban-auth-sign',
      '--file',
      'missing.xdr',
      '--secret',
      signer.secret(),
      '--offline',
      '--expiration-ledger',
      '100',
    ]);
    expect(errorSpy).toHaveBeenCalledWith('❌ Error:', 'file unavailable');

    process.exitCode = undefined;
    errorSpy.mockClear();
    await createSorobanAuthSignCommand({
      getConfig: () => ({ network: 'unknown-network' }),
    }).parseAsync([
      'node',
      'soroban-auth-sign',
      encoded,
      '--secret',
      signer.secret(),
      '--offline',
      '--expiration-ledger',
      '100',
    ]);
    expect(errorSpy.mock.calls.join(' ')).toContain('Unknown network');

    process.exitCode = undefined;
    errorSpy.mockClear();
    const failure = new Error('signing failed');
    await createSorobanAuthSignCommand({
      signEntry: vi.fn().mockRejectedValue(failure),
    }).parseAsync([
      'node',
      'soroban-auth-sign',
      encoded,
      '--secret',
      signer.secret(),
      '--offline',
      '--expiration-ledger',
      '100',
      '--json',
    ]);
    expect(JSON.parse(String(errorSpy.mock.calls[0][0])).error).toBe('signing failed');
    expect(errorSpy.mock.calls.join(' ')).not.toContain(signer.secret());
    expect(process.exitCode).toBe(1);
  });

  it('handles named signer prompts and invalid keystore credentials', async () => {
    const entry = await makeEntry();
    const encoded = entry.toXDR('base64');

    await createSorobanAuthSignCommand({
      prompt: async () => 'passphrase',
      getSecret: () => signer.secret(),
      signEntry: vi.fn().mockResolvedValue(entry),
      summarizeInvocation: () => ({ type: 'execute', args: {}, subInvocations: [] }),
    }).parseAsync([
      'node',
      'soroban-auth-sign',
      encoded,
      '--signer',
      'alice',
      '--offline',
      '--expiration-ledger',
      '100',
    ]);
    expect(process.exitCode).toBeUndefined();

    process.exitCode = undefined;
    errorSpy.mockClear();
    await createSorobanAuthSignCommand({
      prompt: async () => '',
    }).parseAsync([
      'node',
      'soroban-auth-sign',
      encoded,
      '--signer',
      'alice',
      '--offline',
      '--expiration-ledger',
      '100',
    ]);
    expect(errorSpy.mock.calls.join(' ')).toContain('non-empty keystore passphrase');

    process.exitCode = undefined;
    errorSpy.mockClear();
    await createSorobanAuthSignCommand({
      prompt: async () => 'passphrase',
      getSecret: () => 'invalid-stored-secret',
    }).parseAsync([
      'node',
      'soroban-auth-sign',
      encoded,
      '--signer',
      'alice',
      '--offline',
      '--expiration-ledger',
      '100',
    ]);
    expect(errorSpy.mock.calls.join(' ')).toContain('Stored signer key is invalid');
    expect(process.exitCode).toBe(1);
  });
});
