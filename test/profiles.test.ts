import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { loadConfig } from '../src/configload.ts';
import { hasWord, newDraftRoute, profileOf, ProfileError, replySendingMailbox, resolveSignature, SendFromError, sendFromProblem, type RoutedMessage, type RoutingData, type World } from '../src/profiles.ts';
import { baseConfig, makeHome, removeHome, testEnv } from './helpers.ts';

const home = makeHome();
after(() => removeHome(home));
const world: World = loadConfig({ home, env: testEnv(home) });
const mailbox = (id: string) => world.mailboxes.find((m) => m.id === id)!;

const route = (msg: RoutedMessage, mailboxId: string, routing: Partial<RoutingData> = {}, mails: Record<string, string> = {}) =>
  profileOf(world, msg, mailboxId, { routing: { messages: {}, senders: {}, ...routing }, mailProfile: (id) => mails[id] });

describe('profileOf', () => {
  it('a mailbox in one profile: that profile, whatever the rules say', () => {
    assert.equal(route({ messageId: '<m@x>', from: 'bob@side.example', subject: 'sideproject' }, 'main'), 'acme');
    assert.equal(route({ messageId: '<m@x>' }, 'helper'), 'acme');
  });

  it('a shared mailbox without a matching rule: its default profile', () => {
    assert.equal(route({ messageId: '<m@x>', from: 'stranger@example.com', subject: 'Hello' }, 'shared'), 'personal');
  });

  it('1. the override for the message wins', () => {
    assert.equal(route({ messageId: '<m@x>', from: 'mom@example.net' }, 'shared', { messages: { '<m@x>': 'side' } }), 'side');
  });

  it('2. the thread: a referenced Message-ID that is one of our mails, or has an override', () => {
    const msg = { messageId: '<new@x>', inReplyTo: '<ours@x>', references: ['<older@x>', '<ours@x>'], from: 'mom@example.net' };
    assert.equal(route(msg, 'shared', {}, { '<ours@x>': 'side' }), 'side');
    assert.equal(route({ ...msg, inReplyTo: undefined, references: ['<routed@x>'] }, 'shared', { messages: { '<routed@x>': 'side' } }), 'side');
  });

  it('4a. match.to against To, Cc and Delivered-To', () => {
    assert.equal(route({ to: ['Family <FAMILY@mail.example>'] }, 'shared', { senders: { 'bob@x.example': 'side' } }), 'personal');
    assert.equal(route({ to: ['alice@mail.example'], deliveredTo: ['family@mail.example'], from: 'x@side.example' }, 'shared'), 'personal');
  });

  it('4b. the sender: remembered senders, then match.from, then match.domains (subdomains too)', () => {
    assert.equal(route({ from: 'Bob <bob@x.example>' }, 'shared', { senders: { 'bob@x.example': 'side' } }), 'side');
    assert.equal(route({ from: 'mom@example.net', subject: 'sideproject' }, 'shared'), 'personal');
    assert.equal(route({ from: 'shop@eu.side.example' }, 'shared'), 'side');
    assert.equal(route({ from: 'robot@forms.example', author: 'carol@side.example' }, 'shared'), 'side', "a form mail's author is the sender");
  });

  it('4c. keywords in the subject: whole words, case-insensitive, Unicode-aware', () => {
    assert.equal(route({ from: 'x@example.com', subject: 'Re: SideProject launch' }, 'shared'), 'side');
    assert.equal(route({ from: 'x@example.com', subject: 'Nová Objednávka!' }, 'shared'), 'side');
    assert.equal(route({ from: 'x@example.com', subject: 'S objednávkami' }, 'shared'), 'personal');
    assert.equal(route({ from: 'x@example.com', subject: 'mysideprojects' }, 'shared'), 'personal');
    assert.ok(hasWord('Čau, objednávka č. 5', 'OBJEDNÁVKA'));
  });

  it('every step must give a profile containing the mailbox (else it falls through)', () => {
    // Override, thread and remembered sender all point to acme, which doesn't contain "shared".
    const msg = { messageId: '<m@x>', inReplyTo: '<ours@x>', from: 'bob@x.example', subject: 'sideproject' };
    assert.equal(route(msg, 'shared', { messages: { '<m@x>': 'acme', '<ours@x>': 'acme' }, senders: { 'bob@x.example': 'acme' } }, { '<ours@x>': 'acme' }), 'side');
    assert.equal(route({ messageId: '<m@x>' }, 'shared', { messages: { '<m@x>': 'acme' } }), 'personal');
    assert.equal(route({ messageId: '<m@x>' }, 'main', { messages: { '<m@x>': 'side' } }), 'acme');
  });

  it('an unknown mailbox falls to the first profile', () => {
    assert.equal(route({ messageId: '<m@x>' }, 'gone'), 'acme');
  });
});

describe('sendFrom guard', () => {
  it('allows only the profile sending mailboxes', () => {
    assert.equal(sendFromProblem(world, 'acme', 'main'), undefined);
    assert.match(sendFromProblem(world, 'acme', 'shared') ?? '', /mailbox shared is not one profile acme sends from \(sendFrom: main\)/);
    assert.match(sendFromProblem(world, 'acme', 'helper') ?? '', /not one profile acme sends from/);
    assert.match(sendFromProblem(world, 'gone', 'main') ?? '', /profile "gone" is not configured/);
  });

  it('new draft: profile → its first sending mailbox; from must be in sendFrom; ambiguity is a 400', () => {
    assert.deepEqual(newDraftRoute(world, { profile: 'acme' }), { profile: 'acme', mailbox: 'main' });
    assert.deepEqual(newDraftRoute(world, { profile: 'side' }), { profile: 'side', mailbox: 'shared' });
    assert.deepEqual(newDraftRoute(world, { from: mailbox('main') }), { profile: 'acme', mailbox: 'main' }, 'only acme sends from main');
    assert.throws(() => newDraftRoute(world, { profile: 'acme', from: mailbox('shared') }), SendFromError);
    assert.throws(() => newDraftRoute(world, {}), (e: Error) => e instanceof ProfileError && /Which profile\? .*acme \(Acme support and partners\), personal, side/.test(e.message));
    assert.throws(() => newDraftRoute(world, { from: mailbox('shared') }), ProfileError, 'shared sends for two profiles');
    assert.throws(() => newDraftRoute(world, { profile: 'nope' }), /Unknown profile "nope"/);
  });

  it('one profile only: drafts need no profile', () => {
    const c = baseConfig();
    c.profiles = { acme: { ...c.profiles.acme, mailboxes: ['main', 'helper', 'shared'], sendFrom: ['main', 'shared'] } };
    delete c.mailboxes.shared.profile;
    delete (c as { cliAliases?: unknown }).cliAliases;
    const one = makeHome(c);
    try {
      const w = loadConfig({ home: one, env: testEnv(one) });
      assert.deepEqual(newDraftRoute(w, {}), { profile: 'acme', mailbox: 'main' });
      assert.deepEqual(newDraftRoute(w, { from: w.mailboxes[2] }), { profile: 'acme', mailbox: 'shared' });
    } finally {
      removeHome(one);
    }
  });
});

describe('reply sending mailbox', () => {
  it("the original's mailbox when the profile sends from it", () => {
    assert.equal(replySendingMailbox(world, 'side', { addressed: 'shared', foundIn: 'shared' }), 'shared');
    assert.equal(replySendingMailbox(world, 'acme', { addressed: 'main', foundIn: 'helper' }), 'main');
  });

  it('else its replyFrom when the profile sends from that', () => {
    assert.equal(replySendingMailbox(world, 'acme', { addressed: 'helper', foundIn: 'helper' }), 'main');
  });

  it("else the profile's first sending mailbox; never one outside the profile", () => {
    // Addressed to "shared" (not in acme): acme answers from main, not from shared.
    assert.equal(replySendingMailbox(world, 'acme', { addressed: 'shared', foundIn: 'shared' }), 'main');
    assert.equal(replySendingMailbox(world, 'personal', { addressed: 'main', foundIn: 'main' }), 'shared');
    assert.equal(replySendingMailbox(world, 'acme', { foundIn: 'gone' }), 'main');
  });

  it('a profile without a sending mailbox is a 409', () => {
    const w: World = { ...world, profiles: world.profiles.map((p) => (p.id === 'acme' ? { ...p, sendFrom: [] } : p)) };
    assert.throws(() => replySendingMailbox(w, 'acme', { addressed: 'helper', foundIn: 'helper' }), SendFromError);
  });
});

describe('signature resolution', () => {
  it("the mail's own signature first (a name, or null = none)", () => {
    assert.equal(resolveSignature(world, { signature: 'short', profile: 'acme', mailbox: 'main' }), 'short');
    assert.equal(resolveSignature(world, { signature: null, profile: 'acme', mailbox: 'main' }), null);
  });

  it("then the profile's per-mailbox signature, then the profile's, then the mailbox's", () => {
    assert.equal(resolveSignature(world, { profile: 'side', mailbox: 'shared' }), 'short');
    assert.equal(resolveSignature(world, { profile: 'acme', mailbox: 'main' }), 'acme');
    const noProfileSignature: World = { ...world, profiles: world.profiles.map(({ signature: _s, ...p }) => p) };
    assert.equal(resolveSignature(noProfileSignature, { profile: 'acme', mailbox: 'main' }), 'short', "main's own");
  });

  it('null in the profile means none (it stops the chain)', () => {
    const w: World = { ...world, mailboxes: world.mailboxes.map((m) => (m.id === 'shared' ? { ...m, signature: 'acme' } : m)) };
    assert.equal(resolveSignature(w, { profile: 'personal', mailbox: 'shared' }), null);
    assert.equal(resolveSignature(world, { profile: 'personal', mailbox: 'shared' }), null);
  });
});
