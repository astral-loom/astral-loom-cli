import { describe, expect, it } from 'vitest';
import { CliError, ExitCode } from '../../exit-codes.js';
import { validateEndpointUrl } from '../url-guard.js';

describe('validateEndpointUrl', () => {
  it('permits valid https endpoints, including loopback and public IPs', () => {
    for (const url of [
      'https://horizon-testnet.stellar.org',
      'https://soroban-testnet.stellar.org/rpc?x=1',
      'https://localhost:8443',
      'https://127.0.0.1:8443',
      'https://127.1.2.3',
      'https://[::1]:8443',
      'https://8.8.8.8',
      'https://172.15.0.1',
      'https://172.32.0.1',
      'https://[2001:4860:4860::8888]',
    ]) {
      expect(validateEndpointUrl(url)).toBe(url);
    }
  });

  it('blocks dangerous and unsupported URL schemes and malformed URLs', () => {
    for (const url of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/plain,hello',
      'ftp://example.com/file',
    ]) {
      expect(() => validateEndpointUrl(url)).toThrow(CliError);
      expect(() => validateEndpointUrl(url)).toThrow(/scheme/i);
    }

    for (const url of ['', '   ', 'not a url', 'https://']) {
      expect(() => validateEndpointUrl(url)).toThrow(/Invalid endpoint URL/);
    }
    expect(() => validateEndpointUrl(null as unknown as string)).toThrow(/Invalid endpoint URL/);

    try {
      validateEndpointUrl('file:///etc/passwd');
    } catch (error) {
      expect(error).toBeInstanceOf(CliError);
      expect((error as CliError).exitCode).toBe(ExitCode.VALIDATION_ERROR);
    }
  });

  it('blocks remote http endpoints and allows http loopback only with allowHttpLocalhost', () => {
    for (const url of ['http://example.com', 'http://10.0.0.1']) {
      expect(() => validateEndpointUrl(url)).toThrow(/http:\/\//);
    }

    for (const url of [
      'http://localhost:8000',
      'http://127.0.0.1:8000',
      'http://127.2.3.4:8000',
      'http://[::1]:8000',
      'http://[::ffff:7f00:1]:8000',
    ]) {
      expect(() => validateEndpointUrl(url)).toThrow(/--allow-http/);
      expect(validateEndpointUrl(url, { allowHttpLocalhost: true })).toBe(url);
    }

    expect(() =>
      validateEndpointUrl('http://10.0.0.1', {
        allowHttpLocalhost: true,
        allowPrivateNetwork: true,
      }),
    ).toThrow(/http:\/\//);
  });

  it('blocks cloud metadata and link-local addresses even when private networks are allowed', () => {
    for (const url of [
      'https://169.254.169.254/latest/meta-data',
      'https://169.254.170.2/v2/credentials',
      'https://[fd00:ec2::254]/latest/meta-data',
      'https://[::ffff:a9fe:a9fe]/latest/meta-data',
      'https://[fe80::1]/',
      'https://metadata.google.internal/computeMetadata/v1',
      'https://metadata/',
      'https://instance-data.ec2.internal/',
    ]) {
      expect(() => validateEndpointUrl(url)).toThrow(/metadata|link-local/i);
      expect(() => validateEndpointUrl(url, { allowPrivateNetwork: true })).toThrow(
        /metadata|link-local/i,
      );
    }
  });

  it('blocks private network ranges by default and allows them only when opted in', () => {
    const privateUrls = [
      'https://10.0.0.1',
      'https://172.16.0.1',
      'https://172.31.255.255',
      'https://192.168.1.10',
      'https://100.64.0.1',
      'https://[fc00::1]',
      'https://[fd12:3456::1]',
      'https://[::ffff:10.0.0.1]',
      'https://[::ffff:c0a8:101]',
    ];
    for (const url of privateUrls) {
      expect(() => validateEndpointUrl(url)).toThrow(/Private network endpoint/);
      expect(validateEndpointUrl(url, { allowPrivateNetwork: true })).toBe(url);
    }
  });
});
