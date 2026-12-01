// Test homes: temp folders (outside the repo) with a config.json and signatures for made-up people.
// Every mailbox is fake (example domains, 127.0.0.1 hosts, no passwords → "not set up"), and the Keychain
// is never asked (MAILORDOMO_KEYCHAIN=0), so nothing here can reach a real mail server.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const REPO = path.resolve(import.meta.dirname, '..');

/** Two profiles (personal, side) share one mailbox; acme has a read-only mailbox answered from main. */
export function baseConfig() {
  return {
    owner: { name: 'Alice Example', timezone: 'Europe/Prague', ownAddresses: ['alice.private@example.org'], formSenders: ['robot@acme.example'] },
    settings: { QUEUE_DELAY_MIN: '0', QUEUE_DELAY_MAX: '0' },
    signatures: { acme: 'signatures/acme', short: 'signatures/short' },
    mailboxes: {
      main: { address: 'alice@acme.example', smtpHost: '127.0.0.1', imapHost: '127.0.0.1', signature: 'short' },
      helper: { address: 'help@acme.example', imapHost: '127.0.0.1', send: false, replyFrom: 'main' },
      shared: { address: 'alice@mail.example', smtpHost: '127.0.0.1', imapHost: '127.0.0.1', profile: 'personal' },
    } as Record<string, Record<string, unknown>>,
    profiles: {
      acme: {
        label: 'Acme',
        description: 'Acme support and partners',
        mailboxes: ['main', 'helper'],
        sendFrom: ['main'],
        repos: ['repos/*', '~/acme-does-not-exist'],
        signature: 'acme',
        aliases: ['acme-mail'],
      },
      personal: {
        label: 'Personal',
        mailboxes: ['shared'],
        sendFrom: ['shared'],
        signature: null,
        match: { to: ['family@mail.example'], from: ['mom@example.net'] },
      },
      side: {
        label: 'Side project',
        description: 'A side project',
        mailboxes: ['shared'],
        sendFrom: ['shared'],
        signatures: { shared: 'short' },
        match: { to: ['orders@mail.example'], domains: ['side.example'], keywords: ['sideproject', 'objednávka'] },
        triage: false,
      },
    } as Record<string, Record<string, unknown>>,
    cliAliases: { 'side-mail': 'side' } as Record<string, string>,
  };
}

export type TestConfig = ReturnType<typeof baseConfig>;

/** A temp home with the config (as given, or a string written as is) and both signatures. */
export function makeHome(config: unknown = baseConfig(), { dir }: { dir?: string } = {}): string {
  const home = dir ?? fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mailordomo-test-'));
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'config.json'), typeof config === 'string' ? config : JSON.stringify(config, null, 2));
  const acme = path.join(home, 'signatures', 'acme');
  fs.mkdirSync(acme, { recursive: true });
  fs.writeFileSync(path.join(acme, 'signature.html'), '<div>ACME-SIGNATURE Alice Example</div><img src="cid:logo.png" alt="logo">');
  fs.writeFileSync(path.join(acme, 'signature.txt'), 'ACME-SIGNATURE Alice Example');
  fs.writeFileSync(path.join(acme, 'logo.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
  const short = path.join(home, 'signatures', 'short');
  fs.mkdirSync(short, { recursive: true });
  fs.writeFileSync(path.join(short, 'signature.html'), '<div>SHORT-SIGNATURE</div>');
  fs.writeFileSync(path.join(short, 'signature.txt'), 'SHORT-SIGNATURE');
  for (const r of ['a', 'b']) fs.mkdirSync(path.join(home, 'repos', r), { recursive: true });
  return home;
}

export const removeHome = (home: string) => fs.rmSync(home, { recursive: true, force: true });

/** The environment for loading a test home: no Keychain, nothing inherited that could point elsewhere. */
export function testEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    MAILORDOMO_HOME: home,
    MAILORDOMO_KEYCHAIN: '0',
    MAILER_DRY_RUN: '1',
    MAILER_NOTIFY: '0',
    HISTORY_WARM: '0',
    TRIAGE: '0',
    ...extra,
  };
}

/**
 * Points this process at a test home before src/config.ts is imported (it loads at import). Every test
 * file that imports server modules calls this first, then imports them dynamically.
 */
export function useHome(home: string, extra: Record<string, string> = {}) {
  for (const k of Object.keys(process.env)) if (/^(MAILBOX_|MAILER_|MAILORDOMO_|QUEUE_|TRIAGE|INBOX_|HISTORY_)/.test(k)) delete process.env[k];
  Object.assign(process.env, testEnv(home, extra));
}

/** Email addresses in a text that aren't at a reserved example domain (example.com/.org/.net, *.example). */
export function foreignAddresses(text: string): string[] {
  const found = text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g) ?? [];
  return [...new Set(found)].filter((a) => !/@(?:[\w-]+\.)*(?:example\.(?:com|org|net)|[\w-]+\.example)$/i.test(a));
}
