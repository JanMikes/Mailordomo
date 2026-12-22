// Messages a server leaves out of a FETCH with ENVELOPE (iCloud does): read from their headers instead.
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import type { ImapFlow } from 'imapflow';
import { makeHome, removeHome, useHome } from './helpers.ts';

const home = makeHome();
useHome(home);
after(() => removeHome(home));

const { decodeWords, envelopeFromHeaders, fetchMessage, fetchMessages } = await import('../src/envelope.ts');
const { config } = await import('../src/config.ts');
const { syncIndex } = await import('../src/mailbox.ts');
const { mailIndex } = await import('../src/mailindex.ts');

const HEADERS = Buffer.from([
  'Message-ID: <old1@example.com>',
  'From: =?iso-8859-2?Q?Nov=E1k=2C_Bob?= <bob@example.com>',
  'To: "Example, Alice" <alice@acme.example>,',
  ' help@acme.example',
  'Subject: =?utf-8?Q?P=C5?=',
  ' =?utf-8?Q?=99=C3=ADloha?= 2',
  'Date: Tue, 04 Mar 2014 10:00:00 +0100',
  '', '',
].join('\r\n'));

/** A server with these UIDs: `noEnvelope` ones are missing from an ENVELOPE fetch, `dead` ones from every fetch. */
function fakeServer(uids: number[], { noEnvelope = [] as number[], dead = [] as number[] } = {}) {
  const fetches: { uids: number[]; envelope: boolean }[] = [];
  let running = false;
  const client = {
    usable: true,
    mailbox: { uidValidity: 1n },
    list: async () => [{ path: 'Archive', name: 'Archive', specialUse: '\\Archive', flags: new Set() }],
    getMailboxLock: async () => ({ release() {} }),
    search: async () => [...uids],
    async *fetch(range: number[], query: { envelope?: boolean }) {
      assert.ok(!running, 'a command inside a fetch loop deadlocks imapflow');
      running = true;
      fetches.push({ uids: [...range], envelope: !!query.envelope });
      for (const uid of range) {
        if (!uids.includes(uid) || dead.includes(uid) || (query.envelope && noEnvelope.includes(uid))) continue;
        const envelope = query.envelope ? { messageId: `<m${uid}@example.com>`, subject: `Mail ${uid}` } : undefined;
        yield { uid, seq: uid, envelope, headers: HEADERS, flags: new Set(), internalDate: new Date('2014-03-04T09:00:05Z') };
      }
      running = false;
    },
  };
  return { client: client as unknown as ImapFlow, fetches };
}

describe('envelope from headers', () => {
  it('decodes encoded words, also a character split between two of them', () => {
    assert.equal(decodeWords('=?UTF-8?B?xb1sdcWl?= and =?windows-1250?Q?=9Elu=9D?='), 'Žluť and žluť');
    assert.equal(decodeWords('=?utf-8?Q?P=C5?= =?utf-8?Q?=99=C3=ADloha?='), 'Příloha');
    assert.equal(decodeWords('a =?x-unknown?Q?b_c?= d'), 'a b c d');
    assert.equal(decodeWords('2 =? 3'), '2 =? 3');
  });

  it('reads folded headers and names with commas', () => {
    const e = envelopeFromHeaders(HEADERS);
    assert.equal(e.subject, 'Příloha 2');
    assert.equal(e.messageId, '<old1@example.com>');
    assert.deepEqual(e.from, [{ name: 'Novák, Bob', address: 'bob@example.com' }]);
    assert.deepEqual(e.to, [{ name: 'Example, Alice', address: 'alice@acme.example' }, { name: '', address: 'help@acme.example' }]);
    assert.equal(new Date(e.date!).toISOString(), '2014-03-04T09:00:00.000Z');
  });

  it('leaves out missing, empty and broken headers', () => {
    for (const h of [undefined, Buffer.from(''), Buffer.from('Subject:\r\nDate: yesterday\r\nFrom:\r\n\r\n')]) {
      const e = envelopeFromHeaders(h);
      assert.deepEqual([e.date, e.subject, e.messageId, e.from, e.to], [undefined, undefined, undefined, [], []]);
    }
  });
});

describe('fetching by UID', () => {
  it('reads what the server leaves out, and only that, a second time', async () => {
    const { client, fetches } = fakeServer([1, 2, 3], { noEnvelope: [2] });
    const found = await fetchMessages(client, [1, 2, 3, 9], { headers: ['message-id'] });
    assert.deepEqual(found.map((m) => [m.uid, m.envelope?.subject]).sort(), [[1, 'Mail 1'], [2, 'Příloha 2'], [3, 'Mail 3']]);
    assert.deepEqual(fetches, [{ uids: [1, 2, 3, 9], envelope: true }, { uids: [2, 9], envelope: false }]);
    assert.equal((await fetchMessage(client, 2, {}))?.envelope?.messageId, '<old1@example.com>');
    assert.equal(await fetchMessage(client, 9, {}), undefined);
  });

  it('indexes such a message once, and leaves the index alone for one it can never read', async () => {
    const mb = config.mailboxes[0];
    const { client, fetches } = fakeServer([1, 2, 3], { noEnvelope: [2, 3], dead: [3] });
    await syncIndex(mb, client, Date.now() + 10_000);
    const folder = mailIndex.folder(mb.id, 'Archive')!;
    assert.deepEqual(Object.keys(folder.entries), ['1', '2']);
    assert.equal(folder.entries[2].from, '"Novák, Bob" <bob@example.com>');
    assert.ok(mailIndex.complete(mb.id));
    const { version } = mailIndex;
    fetches.length = 0;
    await syncIndex(mb, client, Date.now() + 10_000);
    assert.equal(mailIndex.version, version);
    assert.deepEqual(fetches.map((f) => f.uids), [[3], [3]]);
    assert.ok(mailIndex.complete(mb.id));
  });
});
