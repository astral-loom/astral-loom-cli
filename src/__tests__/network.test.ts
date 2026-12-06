import { describe, it, expect } from 'vitest';
import { Networks } from '@stellar/stellar-sdk';
import { CLI_NETWORKS, SIMULATION_SOURCE_ACCOUNT, resolveNetwork } from '../network.js';

describe('CLI network presets', () => {
  it('resolves testnet, mainnet, and futurenet with valid RPC and Horizon URLs', () => {
    expect(resolveNetwork('testnet')).toMatchObject({
      name: 'testnet',
      horizonUrl: 'https://horizon-testnet.stellar.org',
      rpcUrl: 'https://soroban-testnet.stellar.org',
      networkPassphrase: Networks.TESTNET,
      friendbotUrl: 'https://friendbot.stellar.org',
    });

    expect(resolveNetwork('mainnet')).toMatchObject({
      name: 'mainnet',
      horizonUrl: 'https://horizon.stellar.org',
      rpcUrl: 'https://mainnet.sorobanrpc.com',
      networkPassphrase: Networks.PUBLIC,
    });

    expect(resolveNetwork('futurenet')).toMatchObject({
      name: 'futurenet',
      horizonUrl: 'https://horizon-futurenet.stellar.org',
      rpcUrl: 'https://rpc-futurenet.stellar.org',
      networkPassphrase: Networks.FUTURENET,
      friendbotUrl: 'https://friendbot-futurenet.stellar.org',
    });

    expect(Object.keys(CLI_NETWORKS)).toEqual(['testnet', 'mainnet', 'futurenet']);
    expect(SIMULATION_SOURCE_ACCOUNT).toBe(
      'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
    );
  });

  it('throws on unknown network names', () => {
    expect(() => resolveNetwork('devnet')).toThrow('Unknown network "devnet"');
    expect(() => resolveNetwork('toString')).toThrow('Unknown network "toString"');
  });
});
