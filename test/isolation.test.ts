// Profiles never mix in the inbox view and in follow-ups: a conversation, the mails that count as its
// replies, the same person's other conversations, "Archive conversation" after a reply, and the reply a
// follow-up waits for all stay within one profile. Two profiles (personal, side) share the fake mailbox
// "shared"; the owner routed one of Dan's messages to side by hand. No IMAP (a dry run moves nothing).
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { makeHome, removeHome, useHome } from './helpers.ts';

const home = makeHome();
useHome(home);
after(() => removeHome(home));

const { config } = await import('../src/config.ts');
const { profileOf } = await import('../src/profiles.ts');
const { Store } = await import('../src/store.ts');
const { InboxWatcher } = await import('../src/inbox.ts');
const { FollowUps } = await import('../src/followups.ts');
const { scopeOverview } = await import('../src/scope.ts');
type ScannedMessage = import('../src/mailbox.ts').ScannedMessage;
type InboxOverview = import('../src/inbox.ts').InboxOverview;

/** Dan's messages to the shared mailbox: the same subject, one routed to side, the newer one personal (the mailbox default). */
const routing = { messages: { '<a@example.com>': 'side' } as Record<string, string>, senders: {} };
const route = (m: ScannedMessage) => profileOf(config, m, m.mailbox, { routing, mailProfile: () => undefined });

const scanned = (uid: number, fields: Partial<ScannedMessage>): ScannedMessage => ({
  ref: `shared/inbox:${uid}`,
  mailbox: 'shared',
  folder: 'INBOX',
  uid,
  to: ['alice@mail.example'],
  cc: [],
  subject: '',
  seen: false,
  answered: false,
  flagged: false,
  attachments: [],
  references: [],
  date: new Date(Date.UTC(2026, 10, uid)).toISOString(),
  ...fields,
});
const a = scanned(1, { messageId: '<a@example.com>', from: 'Dan <dan@example.com>', subject: 'Invoice' });
const b = scanned(2, { messageId: '<b@example.com>', from: 'Dan <dan@example.com>', subject: 'Re: Invoice' });
const c = scanned(3, { messageId: '<c@example.com>', from: 'Dan <dan@example.com>', subject: 'Sunday lunch' });
const d = scanned(4, { messageId: '<d@example.com>', from: 'Dan <dan@example.com>', subject: 'Another invoice', inReplyTo: '<a@example.com>', references: ['<a@example.com>'] });

let store: InstanceType<typeof Store>;
let inbox: InstanceType<typeof InboxWatcher>;
let overview: InboxOverview;
let personalReply: number;
let sideMail: number;

before(() => {
  store = new Store();
  inbox = new InboxWatcher(store);
  // Newest first, as a poll leaves it. d answers a (side) but was routed by rules alone: the thread rule
  // finds the override on a, so it's side too.
  Object.assign(inbox as object, { messages: [d, c, b, a] });
  inbox.profileFor = route;
  // A personal-profile draft that (by mistake) replies to side's message a, and a plain side mail to Dan.
  const reply = store.create({ profile: 'personal', mailbox: 'shared', to: 'dan@example.com', subject: 'Re: Invoice', body: 'x' });
  reply.reply = { messageId: '<a@example.com>', references: [], from: 'Dan <dan@example.com>', date: a.date!, subject: 'Invoice', mailbox: 'shared', quote: false, text: '', html: '' };
  store.record(reply, 'edited');
  personalReply = reply.id;
  sideMail = store.create({ profile: 'side', mailbox: 'shared', to: 'dan@example.com', subject: 'Hello', body: 'x' }).id;
  overview = inbox.overview();
});

const item = (o: InboxOverview, id: string) => o.items.find((i) => i.messageId === id)!;

describe('the inbox view keeps every link inside a profile', () => {
  it('routes as expected', () => {
    assert.deepEqual(overview.items.map((i) => [i.messageId, i.profile]), [['<d@example.com>', 'side'], ['<c@example.com>', 'personal'], ['<b@example.com>', 'personal'], ['<a@example.com>', 'side']]);
  });

  it("a conversation doesn't span profiles: same sender and subject in another profile is another conversation", () => {
    // a and d (side) are one conversation; b (personal, "Re: Invoice" from Dan) is not part of it.
    assert.equal(item(overview, '<a@example.com>').state, 'earlier');
    assert.match(item(overview, '<a@example.com>').reason!, /shared\/inbox:4/);
    assert.deepEqual(item(overview, '<d@example.com>').earlier, ['shared/inbox:1']);
    assert.notEqual(item(overview, '<b@example.com>').state, 'earlier');
  });

  it("another profile's mail is no reply: neither threaded (replies) nor plain (mailed them since)", () => {
    for (const i of overview.items) assert.ok(!i.replies.some((r) => r.id === personalReply), `${i.messageId} lists #${personalReply}`);
    // The side mail to Dan counts for side's messages only.
    assert.match(item(overview, '<d@example.com>').reason ?? '', new RegExp(`#${sideMail}`));
    assert.doesNotMatch(item(overview, '<c@example.com>').reason ?? '', new RegExp(`#${sideMail}`));
  });

  it('the same person: only their conversations in the same profile', () => {
    for (const i of overview.items) {
      for (const id of i.samePerson) assert.equal(item(overview, id).profile, i.profile, `${i.messageId} → ${id}`);
    }
    assert.deepEqual(item(overview, '<c@example.com>').samePerson, ['<b@example.com>']);
  });

  it("a scoped overview has no state, reason, link or reply pointing into another profile", () => {
    for (const profile of config.profiles) {
      const scoped = scopeOverview(overview, profile);
      const refs = new Set(scoped.items.map((i) => i.ref));
      const ids = new Set(scoped.items.map((i) => i.messageId));
      const mails = new Set(store.all().filter((m) => m.profile === profile.id).map((m) => m.id));
      for (const i of scoped.items) {
        assert.equal(i.profile, profile.id);
        for (const r of i.earlier) assert.ok(refs.has(r), `${profile.id}: earlier ${r}`);
        for (const s of i.samePerson) assert.ok(ids.has(s), `${profile.id}: samePerson ${s}`);
        for (const r of i.replies) assert.ok(mails.has(r.id), `${profile.id}: reply #${r.id}`);
        for (const m of (i.reason ?? '').matchAll(/#(\d+)/g)) assert.ok(mails.has(Number(m[1])), `${profile.id}: reason ${i.reason}`);
        for (const m of (i.reason ?? '').matchAll(/(\S+\/inbox:\d+)/g)) assert.ok(refs.has(m[1]), `${profile.id}: reason ${i.reason}`);
      }
    }
  });
});

describe('"Archive conversation" after a reply', () => {
  it("moves only the reply's profile's messages, also with archiveSender (dry run: what would move)", async () => {
    const mail = store.create({ profile: 'side', mailbox: 'shared', to: 'dan@example.com', subject: 'Re: Invoice', body: 'x' });
    mail.reply = { messageId: '<d@example.com>', references: ['<a@example.com>'], from: 'Dan <dan@example.com>', date: d.date!, subject: 'Another invoice', mailbox: 'shared', quote: false, text: '', html: '' };
    mail.archive = true;
    mail.archiveSender = true;
    mail.approvedAt = new Date().toISOString();
    const moved = (await inbox.archiveReplied(mail)).flatMap((g) => g.messageIds).sort();
    assert.deepEqual(moved, ['<a@example.com>', '<d@example.com>'], "Dan's personal messages stay");
  });
});

describe('follow-ups', () => {
  let followUps: InstanceType<typeof FollowUps>;
  let side: number;
  let personal: number;

  before(() => {
    followUps = new FollowUps(store);
    const message = (m: ScannedMessage) => ({ ...m, replyTo: [], text: '', html: undefined });
    // Both wait for Dan's answer about the invoice, one in each profile (same subject, same person).
    side = followUps.create({ kind: 'expect', what: 'the invoice (side)', due: '5d' }, { message: message(a), profile: 'side' }).id;
    personal = followUps.create({ kind: 'expect', what: 'the invoice (personal)', due: '5d' }, { message: message(b), profile: 'personal' }).id;
    followUps.profileOf = (f) => f.profile!;
    followUps.messageProfileOf = (m) => route(m as ScannedMessage);
  });

  it('forMessage lists only the follow-ups of the given profile', () => {
    const answer = { messageId: '<x@example.com>', references: [], from: 'dan@example.com', subject: 'Re: Invoice' };
    assert.deepEqual(followUps.forMessage(answer).map((f) => f.id).sort(), [side, personal].sort(), 'no profile: both (same subject and person)');
    assert.deepEqual(followUps.forMessage(answer, 'side').map((f) => f.id), [side]);
    assert.deepEqual(followUps.forMessage(answer, 'personal').map((f) => f.id), [personal]);
  });

  it("a reply is only taken from a message of the follow-up's profile", () => {
    // Dan answers "Re: Invoice" in a message routed to personal: it settles the personal one only.
    const later = new Date(Date.now() + 60_000).toISOString();
    const answer = scanned(9, { messageId: '<answer@example.com>', from: 'Dan <dan@example.com>', subject: 'Re: Invoice', date: later });
    followUps.checkInbox([answer]);
    assert.equal(followUps.get(personal)!.reply?.messageId, '<answer@example.com>');
    assert.equal(followUps.get(side)!.reply, undefined);
  });
});

describe('the duplicate check (duplicates.ts)', () => {
  it('"same message" counts across profiles, "same recipient" only within the profile', async () => {
    const { overlapsOf } = await import('../src/duplicates.ts');
    const now = new Date().toISOString();
    const mail = (id: number, profile: string, fields: Record<string, unknown>) => ({ id, status: 'sent' as const, subject: 'Re: Invoice', to: ['dan@example.com'], cc: [], createdAt: now, sentAt: now, profile, ...fields });
    const existing = [mail(1, 'personal', { reply: { messageId: '<a@example.com>' } }), mail(2, 'personal', {})];
    const reply = { to: ['someone@example.com'], replyTo: '<a@example.com>', profile: 'side' };
    assert.deepEqual(overlapsOf(reply, existing).map((o) => [o.id, o.why]), [[1, 'same-message']]);
    const toDan = { to: ['dan@example.com'], profile: 'side' };
    assert.deepEqual(overlapsOf(toDan, existing), [], "another profile's mail to Dan is no duplicate");
    assert.deepEqual(overlapsOf({ ...toDan, profile: 'personal' }, existing).map((o) => [o.id, o.why]), [[1, 'same-recipient'], [2, 'same-recipient']]);
  });
});
