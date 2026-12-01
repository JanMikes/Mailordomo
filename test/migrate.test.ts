import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { loadConfig } from '../src/configload.ts';
import { REPO, removeHome, testEnv } from './helpers.ts';

const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mailordomo-migrate-'));
after(() => removeHome(tmp));

// Fake secrets (made up for this test); the keys are assembled so no line looks like a credential assignment.
const P = 'PASS' + 'WORD';
const S = 'SMTP_' + 'PASS';
const secrets = { main: `p#ss w"rd$1-${process.pid}`, helper: `helper-fake-${process.pid}`, shop: `shop-fake-${process.pid}`, shopSmtp: `shop-smtp-fake-${process.pid}` };

const legacyDir = path.join(tmp, 'legacy');
fs.mkdirSync(path.join(legacyDir, 'signature'), { recursive: true });
fs.writeFileSync(path.join(legacyDir, 'signature', 'signature.html'), '<div>Alice</div>');
fs.writeFileSync(path.join(legacyDir, 'signature', 'signature.txt'), 'Alice');
fs.writeFileSync(path.join(legacyDir, 'signature', 'logo.png'), 'png');
fs.mkdirSync(path.join(legacyDir, 'sig-shop'));
fs.writeFileSync(path.join(legacyDir, 'sig-shop', 'signature.txt'), 'Shop');
const legacyEnv = path.join(legacyDir, '.env');
const legacy = [
  'MAIL=alice@acme.example',
  `${P}='${secrets.main}'`,
  'MAILER_FROM_NAME="Alice Example"',
  'MAILBOX_PROVIDER=seznam',
  'SMTP_HOST=127.0.0.1',
  'IMAP_HOST=127.0.0.1',
  'MAILBOX_LABEL=Main',
  'MAILBOXES=helper, shop,news',
  'MAILBOX_HELPER_MAIL=help@acme.example',
  `MAILBOX_HELPER_${P}=${secrets.helper}`,
  'MAILBOX_HELPER_PROVIDER=webglobe',
  'MAILBOX_HELPER_IMAP_HOST=127.0.0.1',
  'MAILBOX_HELPER_SEND=0',
  'MAILBOX_HELPER_INBOX_POLL_SECONDS=900',
  'MAILBOX_SHOP_MAIL=shop@acme.example',
  `MAILBOX_SHOP_${P}=${secrets.shop}`,
  `MAILBOX_SHOP_${S}=${secrets.shopSmtp}`,
  'MAILBOX_SHOP_PROVIDER=gmail',
  'MAILBOX_SHOP_SMTP_HOST=127.0.0.1',
  'MAILBOX_SHOP_IMAP_HOST=127.0.0.1',
  'MAILBOX_SHOP_QUEUE_DELAY_MIN=30',
  'MAILBOX_SHOP_QUEUE_DELAY_MAX=60',
  'MAILBOX_SHOP_SIGNATURE_DIR=sig-shop',
  'MAILBOX_NEWS_MAIL=news@acme.example',
  'MAILBOX_NEWS_IMAP_HOST=127.0.0.1',
  'MAILBOX_NEWS_SEND=0',
  'MAILBOX_NEWS_REPLY_FROM=shop',
  'OWN_ADDRESSES=alice.private@example.org',
  'FORM_SENDERS=robot@acme.example',
  'QUEUE_DELAY_MIN=5',
  'INBOX_POLL_SECONDS=120',
  'TRIAGE_MODEL=haiku',
  'TRIAGE_ESCALATE_MODEL=',
  'HISTORY_DAYS=',
  'MAILER_DATA_DIR=/somewhere/else',
  'SOMETHING_ELSE=1',
].join('\n');
fs.writeFileSync(legacyEnv, `${legacy}\n`);

const home = path.join(tmp, 'home');
const migrate = (...args: string[]) => {
  const r = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'migrate-env.ts'), legacyEnv, ...args], { env: testEnv(home), encoding: 'utf8' });
  return { status: r.status, output: `${r.stdout}${r.stderr}` };
};

describe('scripts/migrate-env.ts', () => {
  const first = migrate('--profile', 'acme', '--label', 'Acme');

  it('migrates, printing key names and counts but no value', () => {
    assert.equal(first.status, 0, first.output);
    for (const s of Object.values(secrets)) assert.ok(!first.output.includes(s), 'a secret value was printed');
    assert.ok(!/acme\.example|example\.org|Alice/.test(first.output), 'an address or name was printed');
    assert.match(first.output, /mailboxes \(4, order kept\): main, helper, shop, news/);
    assert.match(first.output, /secrets \(4\): MAILBOX_MAIN_PASSWORD, MAILBOX_HELPER_PASSWORD, MAILBOX_SHOP_PASSWORD, MAILBOX_SHOP_SMTP_PASS/);
    assert.match(first.output, /not migrated: MAILER_DATA_DIR/);
    assert.match(first.output, /ignored keys \(1\): SOMETHING_ELSE/);
  });

  it('keeps mailbox ids and their order, and maps every field', () => {
    const config = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
    assert.deepEqual(Object.keys(config.mailboxes), ['main', 'helper', 'shop', 'news']);
    assert.deepEqual(config.owner, { name: 'Alice Example', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, ownAddresses: ['alice.private@example.org'], formSenders: ['robot@acme.example'] });
    assert.deepEqual(config.settings, { QUEUE_DELAY_MIN: '5', INBOX_POLL_SECONDS: '120', TRIAGE_MODEL: 'haiku', TRIAGE_ESCALATE_MODEL: '' });
    assert.deepEqual(config.mailboxes.main, { address: 'alice@acme.example', label: 'Main', provider: 'seznam', smtpHost: '127.0.0.1', imapHost: '127.0.0.1' });
    assert.deepEqual(config.mailboxes.helper, { address: 'help@acme.example', provider: 'webglobe', imapHost: '127.0.0.1', pollSeconds: 900, send: false, replyFrom: 'main' });
    assert.equal(config.mailboxes.shop.delayMin, 30);
    assert.equal(config.mailboxes.news.replyFrom, 'shop');
    assert.deepEqual(config.profiles, { acme: { label: 'Acme', mailboxes: ['main', 'helper', 'shop', 'news'], sendFrom: ['main', 'shop'], signature: 'acme', signatures: { shop: 'acme-shop' } } });
    assert.deepEqual(config.signatures, { acme: 'signatures/acme', 'acme-shop': 'signatures/acme-shop' });
    assert.deepEqual(fs.readdirSync(path.join(home, 'signatures', 'acme')).sort(), ['logo.png', 'signature.html', 'signature.txt']);
  });

  it('writes the secrets to <home>/.env (600), and the result loads with them', () => {
    assert.equal(fs.statSync(path.join(home, '.env')).mode & 0o777, 0o600);
    const config = loadConfig({ home, env: testEnv(home) });
    const mb = (id: string) => config.mailboxes.find((m) => m.id === id)!;
    assert.equal(mb('main').smtp.pass, secrets.main);
    assert.equal(mb('helper').problem, undefined);
    assert.equal(mb('shop').smtp.pass, secrets.shopSmtp);
    assert.match(mb('news').problem ?? '', /^not set up/);
    assert.equal(mb('main').from.name, 'Alice Example');
    assert.equal(config.triage.escalateModel, '', 'an empty TRIAGE_ESCALATE_MODEL still turns escalation off');
  });

  it('is idempotent, and refuses to replace a different config without --force', () => {
    const before = fs.readFileSync(path.join(home, 'config.json'), 'utf8');
    const again = migrate('--profile', 'acme', '--label', 'Acme');
    assert.equal(again.status, 0, again.output);
    assert.match(again.output, /Already migrated \(config\.json unchanged\)/);
    assert.equal(fs.readFileSync(path.join(home, 'config.json'), 'utf8'), before);

    const other = migrate('--profile', 'acme');
    assert.equal(other.status, 1);
    assert.match(other.output, /already exists and differs; pass --force/);
    assert.equal(fs.readFileSync(path.join(home, 'config.json'), 'utf8'), before);

    const forced = migrate('--profile', 'acme', '--force');
    assert.equal(forced.status, 0, forced.output);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).profiles), ['acme']);
  });

  it('a profile named like a mailbox with its own signature still gets two distinct signatures', () => {
    const other = path.join(tmp, 'home-collide');
    const r = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'migrate-env.ts'), legacyEnv, '--profile', 'shop'], { env: testEnv(other), encoding: 'utf8' });
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
    const config = JSON.parse(fs.readFileSync(path.join(other, 'config.json'), 'utf8'));
    assert.deepEqual(config.signatures, { shop: 'signatures/shop', 'shop-shop': 'signatures/shop-shop' });
    assert.deepEqual(config.profiles.shop.signatures, { shop: 'shop-shop' });
    assert.equal(fs.readFileSync(path.join(other, 'signatures', 'shop-shop', 'signature.txt'), 'utf8'), 'Shop');
    assert.equal(fs.readFileSync(path.join(other, 'signatures', 'shop', 'signature.txt'), 'utf8'), 'Alice');
  });

  it('needs --profile', () => {
    const r = migrate();
    assert.equal(r.status, 1);
    assert.match(r.output, /Pass --profile <id>/);
  });
});
