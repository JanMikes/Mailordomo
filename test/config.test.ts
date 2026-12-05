import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { ConfigError, loadConfig } from '../src/configload.ts';
import { baseConfig, makeHome, removeHome, REPO, testEnv, type TestConfig } from './helpers.ts';

const homes: string[] = [];
after(() => homes.forEach(removeHome));

const load = (config: unknown, extra: Record<string, string> = {}, keychain?: (id: string) => string | undefined) => {
  const home = makeHome(config);
  homes.push(home);
  return loadConfig({ home, env: testEnv(home, extra), keychain });
};

const broken = (change: (c: TestConfig) => void) => {
  const c = structuredClone(baseConfig());
  change(c);
  return c;
};

describe('config.json', () => {
  it('loads a good config: mailboxes in order, profiles, defaults', () => {
    const config = load(baseConfig());
    assert.deepEqual(config.mailboxes.map((m) => m.id), ['main', 'helper', 'shared']);
    assert.equal(config.mailboxes[0].primary, true);
    assert.deepEqual(config.profiles.map((p) => p.id), ['acme', 'personal', 'side']);
    const shared = config.mailboxes.find((m) => m.id === 'shared')!;
    assert.equal(shared.defaultProfile, 'personal');
    assert.equal(config.mailboxes.find((m) => m.id === 'helper')!.defaultProfile, 'acme');
    assert.equal(shared.from.name, 'Alice Example', 'the From name defaults to owner.name');
    assert.equal(config.owner.timezone, 'Europe/Prague');
    assert.deepEqual(config.ownExtra, ['alice.private@example.org']);
    assert.deepEqual(config.formSenders, ['robot@acme.example']);
    assert.equal(config.profiles.find((p) => p.id === 'side')!.triage, false);
    assert.equal(config.profiles.find((p) => p.id === 'acme')!.triage, true);
    assert.equal(config.profiles.find((p) => p.id === 'personal')!.signature, null);
    assert.deepEqual(config.cliAliases, { 'acme-mail': 'acme', 'side-mail': 'side' });
    assert.ok(config.mailboxes.every((m) => m.problem?.startsWith('not set up')), 'no password → not set up');
    assert.equal(config.dataDir, path.join(config.home, 'data'));
  });

  it('owner.locale: a BCP 47 locale, default the system one', () => {
    assert.equal(load(baseConfig()).owner.locale, Intl.DateTimeFormat().resolvedOptions().locale);
    assert.equal(load(broken((c) => Object.assign(c.owner, { locale: 'en-us' }))).owner.locale, 'en-US');
    assert.throws(() => load(broken((c) => Object.assign(c.owner, { locale: 'not a locale' }))), /owner\.locale is not a known BCP 47 locale/);
  });

  it('install.legacy: names and absolute data folders (~ expanded); empty when not given', () => {
    assert.deepEqual(load(baseConfig()).install.legacy, { launchdLabels: [], skills: [], cliLinks: [], dataDirs: [] });
    const config = load(broken((c) => Object.assign(c, { install: { legacy: { launchdLabels: ['org.example.old'], skills: ['old-mailer'], cliLinks: ['old-mail'], dataDirs: ['/srv/old/data', '~/old-data'] } } })));
    assert.deepEqual(config.install.legacy, { launchdLabels: ['org.example.old'], skills: ['old-mailer'], cliLinks: ['old-mail'], dataDirs: ['/srv/old/data', path.join(os.homedir(), 'old-data')] });
  });

  it('sendFrom defaults to the profile mailboxes that send', () => {
    const config = load(broken((c) => delete c.profiles.acme.sendFrom));
    assert.deepEqual(config.profiles.find((p) => p.id === 'acme')!.sendFrom, ['main']);
  });

  const bad: [string, (c: TestConfig) => void, RegExp][] = [
    ['unknown top-level key', (c) => Object.assign(c, { extra: 1 }), /\(top level\) has unknown key\(s\) "extra"/],
    ['missing owner', (c) => delete (c as Partial<TestConfig>).owner, /owner must be an object/],
    ['missing owner.name', (c) => delete (c.owner as Partial<TestConfig['owner']>).name, /owner\.name is required/],
    ['bad time zone', (c) => (c.owner.timezone = 'Mars/Olympus'), /owner\.timezone is not a known time zone/],
    ['bad own address', (c) => (c.owner.ownAddresses = ['nope']), /owner\.ownAddresses has an invalid email address/],
    ['unknown setting', (c) => Object.assign(c.settings, { QUEUE_DELAYY: '1' }), /settings\.QUEUE_DELAYY is not a known setting/],
    ['no mailboxes', (c) => (c.mailboxes = {}), /mailboxes must have at least one mailbox/],
    ['invalid mailbox id', (c) => (c.mailboxes.Main = c.mailboxes.main), /mailboxes\.Main is not a valid id/],
    ['unknown mailbox key', (c) => (c.mailboxes.main.password = 'x'), /mailboxes\.main has unknown key\(s\) "password"/],
    ['missing address', (c) => delete c.mailboxes.main.address, /mailboxes\.main\.address is required/],
    ['bad address', (c) => (c.mailboxes.main.address = 'alice'), /mailboxes\.main\.address must be an email address/],
    ['unknown provider', (c) => (c.mailboxes.main.provider = 'aol'), /mailboxes\.main\.provider must be one of/],
    ['no provider and no hosts', (c) => delete c.mailboxes.main.smtpHost, /mailboxes\.main needs a "provider"/],
    ['port not a number', (c) => (c.mailboxes.main.smtpPort = '465'), /mailboxes\.main\.smtpPort must be a whole number/],
    ['replyFrom on a sending mailbox', (c) => (c.mailboxes.main.replyFrom = 'shared'), /mailboxes\.main\.replyFrom only applies to a read-only mailbox/],
    ['replyFrom to a read-only mailbox', (c) => (c.mailboxes.helper.replyFrom = 'helper'), /mailboxes\.helper\.replyFrom "helper" is not a mailbox that sends/],
    ['mailbox in no profile', (c) => (c.mailboxes.extra = { address: 'x@acme.example', provider: 'gmail' }), /mailboxes\.extra is in no profile/],
    ['shared mailbox without a default profile', (c) => delete c.mailboxes.shared.profile, /mailboxes\.shared\.profile is required: the mailbox is in several profiles \(personal, side\)/],
    ['default profile not one of its profiles', (c) => (c.mailboxes.shared.profile = 'acme'), /mailboxes\.shared\.profile "acme" is not one of the profiles it's in/],
    ['no profiles', (c) => (c.profiles = {}), /profiles must have at least one profile/],
    ['unknown profile key', (c) => (c.profiles.acme.from = ['main']), /profiles\.acme has unknown key\(s\) "from"/],
    ['profile with an unknown mailbox', (c) => (c.profiles.acme.mailboxes = ['main', 'nope']), /profiles\.acme\.mailboxes has an invalid mailbox id/],
    ['profile without mailboxes', (c) => (c.profiles.acme.mailboxes = []), /profiles\.acme\.mailboxes must list at least one mailbox/],
    ['sendFrom outside the profile', (c) => (c.profiles.acme.sendFrom = ['main', 'shared']), /profiles\.acme\.sendFrom has "shared", which is not one of its mailboxes/],
    ['sendFrom a read-only mailbox', (c) => (c.profiles.acme.sendFrom = ['helper']), /profiles\.acme\.sendFrom has "helper", which is read-only/],
    ['unknown profile signature', (c) => (c.profiles.acme.signature = 'fancy'), /profiles\.acme\.signature must be a signature name/],
    ['unknown mailbox signature', (c) => (c.mailboxes.main.signature = 'fancy'), /mailboxes\.main\.signature must be a signature name/],
    ['per-mailbox signature for a mailbox outside the profile', (c) => (c.profiles.side.signatures = { main: 'short' }), /profiles\.side\.signatures\.main is not one of its mailboxes/],
    ['signature folder missing', (c) => (c.signatures.acme = 'signatures/missing'), /signatures\.acme points to .*missing, which is not a directory/],
    ['bad match domain', (c) => (c.profiles.side.match = { domains: ['not a domain'] }), /profiles\.side\.match\.domains has an invalid domain/],
    ['unknown match key', (c) => (c.profiles.side.match = { subject: ['x'] }), /profiles\.side\.match has unknown key\(s\) "subject"/],
    ['triage not a boolean', (c) => (c.profiles.side.triage = 'no'), /profiles\.side\.triage must be true or false/],
    ['cliAlias to an unknown profile', (c) => (c.cliAliases = { 'x-mail': 'nope' }), /cliAliases\.x-mail must name a profile/],
    ['alias claimed by two profiles', (c) => (c.cliAliases = { 'acme-mail': 'side' }), /cliAliases\.acme-mail points to side, but profile acme lists it/],
    ['unknown install key', (c) => Object.assign(c, { install: { old: {} } }), /install has unknown key\(s\) "old"/],
    ['unknown legacy key', (c) => Object.assign(c, { install: { legacy: { agents: [] } } }), /install\.legacy has unknown key\(s\) "agents"/],
    ['legacy skill with a path', (c) => Object.assign(c, { install: { legacy: { skills: ['../skills'] } } }), /install\.legacy\.skills has an invalid skill name/],
    ['legacy skill named mailordomo', (c) => Object.assign(c, { install: { legacy: { skills: ['mailordomo'] } } }), /install\.legacy\.skills has an invalid skill name/],
    ['legacy CLI link with a slash', (c) => Object.assign(c, { install: { legacy: { cliLinks: ['bin/old'] } } }), /install\.legacy\.cliLinks has an invalid command name/],
    ['legacy label of the new agent', (c) => Object.assign(c, { install: { legacy: { launchdLabels: ['com.mailordomo.server'] } } }), /install\.legacy\.launchdLabels has an invalid launchd label/],
    ['relative legacy data folder', (c) => Object.assign(c, { install: { legacy: { dataDirs: ['old/data'] } } }), /install\.legacy\.dataDirs has an invalid absolute path/],
    ['unknown quick reply preset', (c) => Object.assign(c.settings, { QUICK_REPLY_PRESET: 'gpt-max' }), /QUICK_REPLY_PRESET must be one of opus-low, /],
  ];
  for (const [name, change, message] of bad) {
    it(`refuses: ${name}`, () => assert.throws(() => load(broken(change)), (err: Error) => err instanceof ConfigError && message.test(err.message)));
  }

  it('refuses invalid JSON (comments are not allowed)', () => {
    assert.throws(() => load('{ // comment\n}'), /is not valid JSON \(comments aren't allowed\)/);
  });

  it('refuses a missing config.json with a pointer to the migration', () => {
    const home = makeHome();
    homes.push(home);
    fs.rmSync(path.join(home, 'config.json'));
    assert.throws(() => loadConfig({ home, env: testEnv(home) }), /No configuration at .*config\.json.*migrate-env\.ts/);
  });
});

describe('home folder inside the repo', () => {
  it('is refused, unless MAILORDOMO_ALLOW_REPO_HOME=1', () => {
    const home = path.join(REPO, 'test', `.tmp-home-${process.pid}`);
    try {
      makeHome(baseConfig(), { dir: home });
      assert.throws(() => loadConfig({ home, env: testEnv(home) }), /home folder .* is inside the repository/);
      assert.equal(loadConfig({ home, env: testEnv(home, { MAILORDOMO_ALLOW_REPO_HOME: '1' }) }).home, home);
    } finally {
      removeHome(home);
    }
  });

  it('refuses a data folder inside the repo too', () => {
    assert.throws(() => load(baseConfig(), { MAILER_DATA_DIR: path.join(REPO, 'data') }), /data folder .* is inside the repository/);
  });
});

describe('settings and secrets', () => {
  it('reads a setting from the environment first, then config.json, then the default', () => {
    const c = broken((x) => Object.assign(x.settings, { QUEUE_UNDO_SECONDS: '7', INBOX_LIMIT: 50 }));
    assert.equal(load(c).queue.undoSeconds, 7);
    assert.equal(load(c).inbox.limit, 50);
    assert.equal(load(c, { QUEUE_UNDO_SECONDS: '3' }).queue.undoSeconds, 3);
    assert.equal(load(baseConfig()).queue.undoSeconds, 10);
  });

  it('takes passwords from <home>/.env and the Keychain, and leaves process.env alone', () => {
    const home = makeHome();
    homes.push(home);
    const key = ['MAILBOX', 'MAIN', 'PASSWORD'].join('_');
    fs.writeFileSync(path.join(home, '.env'), `${key}=fake-test-value\n`, { mode: 0o600 });
    const asked: string[] = [];
    const keychain = (id: string) => {
      asked.push(id);
      return id === 'shared' ? 'fake-keychain-value' : undefined;
    };
    const config = loadConfig({ home, env: testEnv(home, { MAILORDOMO_KEYCHAIN: '1' }), keychain });
    const mb = (id: string) => config.mailboxes.find((m) => m.id === id)!;
    assert.equal(mb('main').problem, undefined);
    assert.equal(mb('main').smtp.pass, 'fake-test-value');
    assert.equal(mb('shared').problem, undefined);
    assert.match(mb('helper').problem ?? '', /^not set up/);
    assert.deepEqual(asked, ['helper', 'shared'], 'the Keychain is asked only when .env has nothing');
    assert.equal(process.env[key], undefined);

    asked.length = 0;
    loadConfig({ home, env: testEnv(home), keychain });
    assert.deepEqual(asked, [], 'MAILORDOMO_KEYCHAIN=0 never asks the Keychain');
  });
});
