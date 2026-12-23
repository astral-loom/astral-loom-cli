import { describe, it, expect, vi, beforeEach } from 'vitest';

const runRepl = vi.hoisted(() => vi.fn(async () => 0));
vi.mock('../../repl/session.js', () => ({ runRepl }));

import { replCommand } from '../repl.js';

describe('repl command', () => {
  beforeEach(() => runRepl.mockClear());

  it('passes the session options to the lazily loaded REPL', async () => {
    await replCommand.parseAsync(['node', 'repl', '-n', 'futurenet', '--rpc-url', 'http://rpc']);
    expect(runRepl).toHaveBeenCalledWith({
      network: 'futurenet',
      rpcUrl: 'http://rpc',
      history: true,
    });
  });

  it('supports --no-history', async () => {
    await replCommand.parseAsync(['node', 'repl', '--no-history']);
    expect(runRepl).toHaveBeenCalledWith({ history: false });
  });
});
