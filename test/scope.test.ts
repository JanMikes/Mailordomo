// Scoping by profile (src/scope.ts): which profile a message is in beyond profileOf's header rules, and
// the inbox overview of one profile. Two profiles (personal, side) share the fake mailbox "shared".
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { makeHome, removeHome, useHome } from './helpers.ts';

const home = makeHome();
useHome(home);
after(() => removeHome(home));

// Loaded after useHome: src/config.ts reads the home at import.
const { config, ownAddresses } = await import('../src/config.ts');
const { profileOf, candidateProfiles } = await import('../src/profiles.ts');
const { fillScoped, Scope, scopeOverview } = await import('../src/scope.ts');
type IndexEntry = import('../src/mailindex.ts').IndexEntry;

const entry = (uid: number, fields: Partial<IndexEntry>): IndexEntry => ({ uid, references: [], to: [], cc: [], subject: '', seen: true, answered: false, flagged: false, ...fields });

/** A Scope over a fake index: mailbox → entries. */
function makeScope(index: Record<string, IndexEntry[]>, opts: { overrides?: Record<string, string>; stored?: Record<string, string> } = {}) {
  const routing = { messages: opts.overrides ?? {}, senders: {} };
  const stored = opts.stored ?? {};
  let routed = 0;
  const scope = new Scope({
    mailboxOrder: () => config.mailboxes.map((m) => m.id),
    route: (m, mailbox) => {
      routed++;
      return profileOf(config, m, mailbox, { routing, mailProfile: (id) => stored[id] });
    },
    override: (id) => routing.messages[id],
    candidates: (mailbox) => candidateProfiles(config, mailbox).map((p) => p.id),
    copies: (id) => Object.entries(index).flatMap(([mailbox, entries]) => entries.filter((e) => e.messageId === id).map((e) => ({ mailbox, entry: e }))),
    storedProfile: (id) => stored[id],
    own: ownAddresses,
    formAuthor: () => undefined,
    version: () => 1,
  });
  return { scope, routed: () => routed };
}

const fromSide = entry(1, { messageId: '<q@side.example>', from: 'Carol <carol@side.example>', to: ['alice@mail.example'], subject: 'Question' });
const ownReply = entry(2, { messageId: '<r@mail.example>', inReplyTo: '<q@side.example>', references: ['<q@side.example>'], from: 'Alice <alice@mail.example>', to: ['carol@side.example'], subject: 'Re: Question' });
const ownReply2 = entry(3, { messageId: '<r2@mail.example>', inReplyTo: '<r@mail.example>', references: ['<q@side.example>', '<r@mail.example>'], from: 'alice@mail.example', to: ['carol@side.example'], subject: 'Re: Question' });
const fromMom = entry(4, { messageId: '<m@example.net>', from: 'mom@example.net', to: ['alice@mail.example'], subject: 'Sunday' });

describe('Scope.ofMessage', () => {
  it('routes by profileOf when nothing else applies', () => {
    const { scope } = makeScope({ shared: [fromSide, fromMom] });
    assert.equal(scope.ofEntry('shared', fromSide), 'side', 'match.domains');
    assert.equal(scope.ofEntry('shared', fromMom), 'personal', 'match.from');
  });

  it("the owner's own reply sent from another client takes the profile of the message it answers (also two levels up)", () => {
    const { scope } = makeScope({ shared: [fromSide, ownReply, ownReply2] });
    assert.equal(scope.ofEntry('shared', ownReply), 'side');
    assert.equal(scope.ofEntry('shared', ownReply2), 'side');
    // Without the original in the index there's nothing to inherit: the mailbox default.
    assert.equal(makeScope({ shared: [ownReply] }).scope.ofEntry('shared', ownReply), 'personal');
  });

  it('the Sent copy of a mail sent from here keeps the mail profile', () => {
    const sent = entry(5, { messageId: '<ours@mail.example>', from: 'alice@mail.example', to: ['stranger@example.com'], subject: 'Hello' });
    const { scope } = makeScope({ shared: [sent] }, { stored: { '<ours@mail.example>': 'side' } });
    assert.equal(scope.ofEntry('shared', sent), 'side');
  });

  it("an override for the message wins over the stored mail's profile; one outside the mailbox's profiles is ignored", () => {
    const sent = entry(5, { messageId: '<ours@mail.example>', from: 'alice@mail.example' });
    assert.equal(makeScope({ shared: [sent] }, { stored: { '<ours@mail.example>': 'side' }, overrides: { '<ours@mail.example>': 'personal' } }).scope.ofEntry('shared', sent), 'personal');
    assert.equal(makeScope({ shared: [sent] }, { stored: { '<ours@mail.example>': 'acme' } }).scope.ofEntry('shared', sent), 'personal');
  });

  it('a message in several mailboxes has one profile: that of its copy in the first configured mailbox', () => {
    const copy = entry(9, { messageId: '<both@x.example>', from: 'carol@side.example', to: ['alice@acme.example', 'alice@mail.example'], subject: 'Both' });
    const { scope } = makeScope({ main: [copy], shared: [copy] });
    assert.equal(scope.ofMessage({ messageId: '<both@x.example>', mailbox: 'shared', from: 'carol@side.example' }), 'acme');
  });

  it('memoizes per index version', () => {
    const indexed = { ...fromSide, deliveredTo: [], xOriginalTo: [] };
    const { scope, routed } = makeScope({ shared: [indexed] });
    scope.ofEntry('shared', indexed);
    scope.ofEntry('shared', indexed);
    assert.equal(routed(), 1);
    scope.invalidate();
    scope.ofEntry('shared', indexed);
    assert.equal(routed(), 2);
  });

  it('routes by Delivered-To / X-Original-To from the index, the same in every view, whatever the caller passes', () => {
    // To a forwarding alias of the shared mailbox (Bcc): only X-Original-To says it's side's (match.to), not
    // the mailbox default (personal).
    const viaAlias = entry(10, { messageId: '<order@example.com>', from: 'Uncle <uncle@example.com>', to: ['uncle@example.com'], subject: 'Hello', deliveredTo: ['alice@mail.example'], xOriginalTo: ['orders@mail.example'] });
    const { scope } = makeScope({ shared: [viaAlias] });
    // A bare summary (no delivery headers) first, then the entry: the same answer, from the index.
    assert.equal(scope.ofMessage({ messageId: '<order@example.com>', mailbox: 'shared', from: 'uncle@example.com', subject: 'Hello' }), 'side');
    assert.equal(scope.ofEntry('shared', viaAlias), 'side');
    // A full message without them (e.g. read with fewer headers) doesn't change it: the index decides.
    assert.equal(scope.ofMessage({ messageId: '<order@example.com>', mailbox: 'shared', from: 'uncle@example.com', subject: 'Hello', references: [], deliveredTo: [] }), 'side');
    // Delivered-To counts the same way.
    const delivered = entry(11, { messageId: '<order2@example.com>', from: 'uncle@example.com', subject: 'Hello', deliveredTo: ['orders@mail.example'], xOriginalTo: [] });
    assert.equal(makeScope({ shared: [delivered] }).scope.ofEntry('shared', delivered), 'side');
  });

  it("doesn't memoize a profile routed from an entry indexed before the delivery headers were kept, or from the caller's copy", () => {
    const old = entry(12, { messageId: '<old@example.com>', from: 'uncle@example.com', subject: 'Hello' });
    const { scope, routed } = makeScope({ shared: [old] });
    scope.ofEntry('shared', old);
    scope.ofEntry('shared', old);
    assert.equal(routed(), 2, 'routed again: a later sync may fill in the delivery headers');
    const notIndexed = { messageId: '<new@example.com>', mailbox: 'shared', from: 'uncle@example.com', subject: 'Hello' };
    scope.ofMessage(notIndexed);
    scope.ofMessage(notIndexed);
    assert.equal(routed(), 4);
  });
});

describe('inbox overview of one profile', () => {
  let overview: import('../src/inbox.ts').InboxOverview;

  before(async () => {
    const { Store } = await import('../src/store.ts');
    const { InboxWatcher } = await import('../src/inbox.ts');
    const inbox = new InboxWatcher(new Store());
    const scanned = (uid: number, e: IndexEntry, mailbox = 'shared') => ({
      ...e,
      ref: `${mailbox}/inbox:${uid}`,
      mailbox,
      folder: 'INBOX',
      uid,
      date: new Date(Date.UTC(2026, 10, uid)).toISOString(),
      seen: false,
      attachments: [],
    });
    const messages = [
      scanned(1, fromSide),
      scanned(4, fromMom),
      scanned(6, entry(6, { messageId: '<later@side.example>', from: 'carol@side.example', to: ['alice@mail.example'], subject: 'Another thing' })),
      scanned(7, entry(7, { messageId: '<acme@x.example>', from: 'bob@example.com', to: ['alice@acme.example'], subject: 'Acme question' }), 'main'),
    ];
    // The last poll's picture, as InboxWatcher keeps it: newest first (no IMAP here).
    Object.assign(inbox as object, { messages: messages.reverse() });
    const { scope } = makeScope({ shared: [fromSide, fromMom] });
    inbox.profileFor = (m) => scope.ofMessage(m);
    overview = inbox.overview();
  });

  it('every item carries its profile', () => {
    assert.deepEqual(
      overview.items.map((i) => [i.messageId, i.profile]),
      [
        ['<acme@x.example>', 'acme'],
        ['<later@side.example>', 'side'],
        ['<m@example.net>', 'personal'],
        ['<q@side.example>', 'side'],
      ],
    );
  });

  it("keeps only the profile's items, counts, mailboxes and same-person links", () => {
    const side = scopeOverview(overview, config.profiles.find((p) => p.id === 'side')!);
    assert.deepEqual(side.items.map((i) => i.messageId), ['<later@side.example>', '<q@side.example>']);
    assert.equal(side.counts['needs-reply'], 2);
    assert.deepEqual(side.mailboxes, ['shared']);
    assert.deepEqual(side.items.find((i) => i.messageId === '<later@side.example>')!.samePerson, ['<q@side.example>']);
    const personal = scopeOverview(overview, config.profiles.find((p) => p.id === 'personal')!);
    assert.deepEqual(personal.items.map((i) => i.messageId), ['<m@example.net>']);
    assert.equal(personal.counts['needs-reply'], 1);
    const acme = scopeOverview(overview, config.profiles.find((p) => p.id === 'acme')!);
    assert.deepEqual(acme.items.map((i) => i.messageId), ['<acme@x.example>']);
    assert.deepEqual(acme.mailboxes, ['main', 'helper']);
    assert.equal(overview.items.length, 4, 'the full overview is untouched');
  });
});

describe('fillScoped (a scoped /api/inbox page from IMAP lists that mix profiles)', () => {
  /** 500 messages, newest first; only every 10th is the profile's. */
  const source = (asked: number[]) => async (count: number) => {
    asked.push(count);
    return { messages: Array.from({ length: Math.min(count, 500) }, (_, i) => ({ n: i, mine: i % 10 === 0 })), errors: [] as string[] };
  };

  it('asks for more (doubling, at most 200 and 4 rounds) until the page is full', async () => {
    const asked: number[] = [];
    const page = await fillScoped(source(asked), (m) => m.mine, 10);
    assert.deepEqual(asked, [30, 60, 120]);
    assert.deepEqual(page.messages.map((m) => m.n), [0, 10, 20, 30, 40, 50, 60, 70, 80, 90]);
  });

  it('stops at the bound with what it has, and when the source runs out', async () => {
    const asked: number[] = [];
    assert.equal((await fillScoped(source(asked), (m) => m.mine, 50)).messages.length, 20);
    assert.deepEqual(asked, [150, 200]);
    const few: number[] = [];
    const short = async (count: number) => (few.push(count), { messages: [{ n: 1, mine: false }], errors: [] });
    assert.deepEqual((await fillScoped(short, (m) => m.mine, 5)).messages, []);
    assert.deepEqual(few, [15]);
  });
});
