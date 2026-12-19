import { describe, it, expect } from 'vitest';
import { Command } from 'commander';
import {
  Account,
  Asset,
  Keypair,
  Operation,
  Transaction,
  TransactionBuilder,
} from '@stellar/stellar-sdk';
import { CLI_NETWORKS } from '../../network.js';
import { addDryRunOption, addPrintXdrOption, renderDryRunSummary } from '../dry-run.js';

function buildPaymentTx(passphrase: string, sign = false): Transaction {
  const kp = Keypair.random();
  const tx = new TransactionBuilder(new Account(kp.publicKey(), '10'), {
    fee: '100',
    networkPassphrase: passphrase,
  })
    .addOperation(
      Operation.payment({
        destination: Keypair.random().publicKey(),
        asset: Asset.native(),
        amount: '5',
      }),
    )
    .setTimeout(180)
    .build();
  if (sign) {
    tx.sign(kp);
  }
  return tx;
}

describe('dry-run utility', () => {
  it('adds --dry-run and --print-xdr options to commander commands', () => {
    const cmd = addPrintXdrOption(addDryRunOption(new Command('test')));
    const flags = cmd.options.map((opt) => opt.long);
    expect(flags).toContain('--dry-run');
    expect(flags).toContain('--print-xdr');
  });

  it('renders human-readable and JSON summaries for signed and unsigned transactions', () => {
    const network = CLI_NETWORKS.testnet;
    const signedTx = buildPaymentTx(network.networkPassphrase, true);

    const human = renderDryRunSummary({ network, tx: signedTx });
    expect(human).toContain('Dry Run Summary (not submitted to network)');
    expect(human).toContain('Network: testnet');
    expect(human).toContain('Type: transaction');
    expect(human).toContain(`Hash: ${Buffer.from(signedTx.hash()).toString('hex')}`);
    expect(human).toContain('Fee: 100 stroops');
    expect(human).toContain('Signatures: 1 (signed)');
    expect(human).toContain('Operations (1): payment');

    const jsonStr = renderDryRunSummary({ network, tx: signedTx, json: true });
    const parsed = JSON.parse(jsonStr);
    expect(parsed).toMatchObject({
      dryRun: true,
      network: 'testnet',
      networkPassphrase: network.networkPassphrase,
      type: 'transaction',
      hash: Buffer.from(signedTx.hash()).toString('hex'),
      source: signedTx.source,
      sequence: signedTx.sequence,
      fee: '100',
      signatureCount: 1,
      signed: true,
      operations: ['payment'],
      xdr: signedTx.toXDR(),
    });

    const unsignedTx = buildPaymentTx(network.networkPassphrase, false);
    const unsignedHuman = renderDryRunSummary({ network, tx: unsignedTx });
    expect(unsignedHuman).toContain('Signatures: 0 (unsigned)');
  });

  it('renders fee bump transactions with feeSource in human and JSON modes', () => {
    const network = CLI_NETWORKS.testnet;
    const innerTx = buildPaymentTx(network.networkPassphrase, true);
    const feeSourceKp = Keypair.random();
    const feeBumpTx = TransactionBuilder.buildFeeBumpTransaction(
      feeSourceKp,
      '200',
      innerTx,
      network.networkPassphrase,
    );
    feeBumpTx.sign(feeSourceKp);

    const human = renderDryRunSummary({ network, tx: feeBumpTx });
    expect(human).toContain('Type: fee_bump');
    expect(human).toContain(`Fee Source: ${feeSourceKp.publicKey()}`);
    expect(human).toContain('Fee: 400 stroops');

    const parsed = JSON.parse(renderDryRunSummary({ network, tx: feeBumpTx, json: true }));
    expect(parsed.type).toBe('fee_bump');
    expect(parsed.feeSource).toBe(feeSourceKp.publicKey());
    expect(parsed.source).toBe(innerTx.source);
    expect(parsed.operations).toEqual(['payment']);
  });

  it('includes simulation details and handles BigInt return values safely', () => {
    const network = CLI_NETWORKS.testnet;
    const tx = buildPaymentTx(network.networkPassphrase, false);

    const human = renderDryRunSummary({
      network,
      tx,
      simulation: { minResourceFee: '4321', returnValue: 999999999999n },
    });
    expect(human).toContain('Min Resource Fee: 4321 stroops');
    expect(human).toContain('Return Value: "999999999999"');

    const parsed = JSON.parse(
      renderDryRunSummary({
        network,
        tx,
        simulation: { minResourceFee: '4321', returnValue: 999999999999n },
        json: true,
      }),
    );
    expect(parsed.simulation).toEqual({
      minResourceFee: '4321',
      returnValue: '999999999999',
    });
  });
});
