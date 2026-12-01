// Triage per profile: the generic prompt with the owner, the profile's description and triage.md;
// a profile with `triage: false` never reaches the model. Nothing here runs the model.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { makeHome, removeHome, useHome } from './helpers.ts';

const home = makeHome();
fs.mkdirSync(path.join(home, 'profiles', 'acme'), { recursive: true });
fs.writeFileSync(path.join(home, 'profiles', 'acme', 'triage.md'), 'Orders from wholesale partners are high.');
useHome(home, { TRIAGE: '1', CLAUDE_BIN: '/nonexistent/claude' });
after(() => removeHome(home));

const { audienceFor, buildPrompt, systemPrompt } = await import('../src/classify.ts');
const { Triage } = await import('../src/triage.ts');
type Item = Parameters<InstanceType<typeof Triage>['view']>[0] & { ref: string; references: string[]; earlier: string[]; attachments: [] };

describe('triage prompt', () => {
  it('is generic, with the owner, the timezone, the profile description and its triage.md', () => {
    const prompt = systemPrompt(audienceFor('acme'));
    assert.match(prompt, /^You triage incoming email for Alice Example\./);
    assert.match(prompt, /ISO local time in Europe\/Prague/);
    assert.match(prompt, /profile Acme: Acme support and partners\./);
    assert.match(prompt, /GUIDANCE FROM ALICE EXAMPLE FOR THIS PROFILE[^\n]*\nOrders from wholesale partners are high\./);
    // The owner is the configured one, and the generic text names nobody else: its only "Firstname
    // Lastname" or possessive name is the owner's, and it has no email address.
    const template = systemPrompt({ owner: 'Alice Example', timezone: 'UTC' });
    assert.deepEqual([...new Set(template.match(/\b[A-Z][a-z]+(?:\s+[A-Z][a-z]+)+/g))], ['Alice Example']);
    assert.deepEqual([...new Set(template.match(/\b[A-Z][a-z]+'s\b/g))], ["Example's"]);
    assert.ok(!template.includes('@'));
    const plain = systemPrompt(audienceFor('personal'));
    assert.ok(!/GUIDANCE FROM/.test(plain), 'no triage.md, no guidance section');
    assert.match(plain, /profile Personal\./);
  });

  it('says "Mailordomo context" and the owner in the user prompt', () => {
    const prompt = buildPrompt({ mailbox: 'main', subject: 'Hi', attachments: [], text: 'Hello', context: ['A calendar invitation is attached.'] });
    assert.match(prompt, /Received in Alice Example's mailbox: main\./);
    assert.match(prompt, /Mailordomo context: A calendar invitation is attached\./);
    assert.match(prompt, /\(Europe\/Prague\)\./);
  });
});

describe('triage: false', () => {
  it("keeps the profile's messages away from the model", () => {
    const item = (messageId: string, profile: string): Item => ({ messageId, profile, state: 'needs-reply', from: 'bob@example.com', date: new Date().toISOString(), ref: messageId, references: [], earlier: [], attachments: [] });
    const items = [item('<a@x>', 'acme'), item('<b@x>', 'side')];
    const triage = new Triage({ items: () => items as never, polling: () => false, noteOf: () => undefined });
    assert.equal(triage.view(items[0])?.status, 'queued');
    assert.equal(triage.view(items[1]), undefined);
    const wanted = (triage as unknown as { wanted(): { messageId: string }[] }).wanted().map((i) => i.messageId);
    assert.deepEqual(wanted, ['<a@x>']);
  });
});
