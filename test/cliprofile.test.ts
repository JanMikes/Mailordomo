// The CLI's profile resolution and `secret set` argv: pure functions, no server, no Keychain.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { invokedName, isInside, profileForCwd, resolveProfile, secretSetArgv } from '../src/cliprofile.ts';

const profiles = [
  { id: 'acme', repos: ['/work/acme', '/work/shared'] },
  { id: 'side', repos: ['/work/acme/side-tool', '/work/glob/*'] },
  { id: 'personal', repos: ['/work/shared'] },
];
const cliAliases = { 'acme-mail': 'acme', 'side-mail': 'side' };
const base = { cwd: '/work/acme/src', cliAliases, profiles };

describe('resolveProfile', () => {
  it('--profile wins over everything', () => {
    assert.deepEqual(resolveProfile({ ...base, flag: 'personal', env: 'side', invokedAs: 'acme-mail' }), { profile: 'personal', source: 'flag' });
  });

  it('then MAILORDOMO_PROFILE, over the alias and the cwd', () => {
    assert.deepEqual(resolveProfile({ ...base, env: 'side', invokedAs: 'acme-mail' }), { profile: 'side', source: 'env' });
  });

  it('then the invoked name, if it is an alias, over the cwd', () => {
    assert.deepEqual(resolveProfile({ ...base, invokedAs: 'side-mail' }), { profile: 'side', source: 'alias' });
    assert.deepEqual(resolveProfile({ ...base, invokedAs: 'mailordomo' }), { profile: 'acme', source: 'cwd' }, 'the plain name is no alias');
    assert.deepEqual(resolveProfile({ ...base, invokedAs: 'constructor', cwd: '/elsewhere' }), { source: 'none' }, 'only own keys of cliAliases');
  });

  it('then the cwd inside a repo: the longest match wins', () => {
    assert.equal(resolveProfile({ ...base, cwd: '/work/acme' }).profile, 'acme');
    assert.equal(resolveProfile({ ...base, cwd: '/work/acme/side-tool/lib' }).profile, 'side', 'the nested repo is more specific');
    assert.equal(resolveProfile({ ...base, cwd: '/work/shared' }).profile, 'acme', 'a tie goes to the first profile');
  });

  it('matches whole path segments only', () => {
    assert.equal(resolveProfile({ ...base, cwd: '/work/acme-other' }).profile, undefined);
    assert.equal(isInside('/work/acme-other', '/work/acme'), false);
    assert.equal(isInside('/work/acme/x', '/work/acme'), true);
  });

  it('a repo that still has a glob matches the cwd or a parent', () => {
    assert.equal(profileForCwd('/work/glob/one/deep/er', profiles), 'side');
    assert.equal(profileForCwd('/work/glob', profiles), undefined);
  });

  it('none when nothing applies', () => {
    assert.deepEqual(resolveProfile({ cwd: '/tmp/x' }), { source: 'none' });
    assert.deepEqual(resolveProfile({ ...base, cwd: '/' }), { source: 'none' });
  });

  it('empty flag or env values count as not given', () => {
    assert.equal(resolveProfile({ ...base, flag: '', env: '' }).source, 'cwd');
  });
});

describe('invokedName', () => {
  it('strips the directory and a script extension', () => {
    assert.equal(invokedName('/repo/bin/mailordomo.ts'), 'mailordomo');
    assert.equal(invokedName('/Users/x/.local/bin/side-mail'), 'side-mail');
    assert.equal(invokedName(undefined), '');
  });
});

describe('secretSetArgv', () => {
  it('names service and account, and ends with a bare -w so security prompts for the password', () => {
    const argv = secretSetArgv('main');
    assert.deepEqual(argv, ['add-generic-password', '-U', '-s', 'mailordomo', '-a', 'main', '-w']);
    assert.equal(argv.at(-1), '-w');
  });
});
