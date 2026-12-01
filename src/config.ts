// The configuration the server runs with: loaded once from the home folder (see configload.ts).
import { loadConfig, ROOT, type MailboxConfig, type ProfileConfig } from './configload.ts';

export { ROOT };
export type { Config, MailboxConfig, Owner, ProfileConfig, ProfileMatch, SignatureConfig } from './configload.ts';

export const config = loadConfig();

/** The first mailbox in config.json: its refs have no prefix, and mails from before there were several mailboxes belong to it. */
export const primaryMailbox = (): MailboxConfig => config.mailboxes[0];

/** By id, or by address ("support", "info@example.com"); case-insensitive. */
export function findMailbox(idOrAddress: string): MailboxConfig | undefined {
  const wanted = idOrAddress.trim().toLowerCase().replace(/^.*<([^>]+)>$/, '$1');
  return config.mailboxes.find((m) => m.id === wanted) ?? config.mailboxes.find((m) => m.from.address.toLowerCase() === wanted || m.smtp.user.toLowerCase() === wanted);
}

/**
 * The mailbox a mail is sent from. Mails created before there were several mailboxes have none and
 * belong to the first one. A mailbox removed from config.json comes back as a placeholder that can't send.
 */
export function mailboxOf(mail: { mailbox?: string }): MailboxConfig {
  if (!mail.mailbox) return primaryMailbox();
  const found = config.mailboxes.find((m) => m.id === mail.mailbox);
  if (found) return found;
  const primary = primaryMailbox();
  return { ...primary, id: mail.mailbox, label: mail.mailbox, primary: false, problem: `mailbox "${mail.mailbox}" is no longer configured in config.json` };
}

export const findProfile = (id: string | undefined): ProfileConfig | undefined => (id ? config.profiles.find((p) => p.id === id) : undefined);

/** The profile a mailbox's mail belongs to when nothing else decides (its only or `profile` one). Unknown mailbox: the first profile. */
export const defaultProfileId = (mailboxId: string | undefined): string =>
  config.mailboxes.find((m) => m.id === (mailboxId ?? primaryMailbox().id))?.defaultProfile ?? config.profiles[0].id;

/**
 * The profile a mail counts in for reads and scoping: its own, or when that's missing (from before
 * profiles) or no longer configured, its mailbox's default. Sending never uses this: approve and the
 * queue check the stored `profile` itself, so a mail with a stale profile is held, not sent.
 */
export const effectiveProfile = (mail: { profile?: string; mailbox?: string }): string =>
  mail.profile && findProfile(mail.profile) ? mail.profile : defaultProfileId(mail.mailbox);

/** Mailboxes whose IMAP can be read (credentials present). */
export const readableMailboxes = (): MailboxConfig[] => config.mailboxes.filter((m) => !m.problem);

/** A read-only mailbox never sends; one without credentials only in a dry run. */
export const canSend = (m: MailboxConfig): boolean => m.send && (config.dryRun || !m.problem);

/** Why a mailbox can't send, if it can't. */
export const cantSendReason = (m: MailboxConfig): string | undefined =>
  canSend(m) ? undefined : m.send ? m.problem : `read-only (only read; replies to its mail go from ${sendingMailbox(m)?.id ?? "its profile's sending mailbox"})`;

/**
 * The mailbox that sends on a mailbox's behalf: itself, or for a read-only one its `replyFrom`, else the
 * first sending mailbox of its default profile. For display; a reply's sender is chosen within its profile (profiles.ts).
 */
export const sendingMailbox = (m: MailboxConfig): MailboxConfig | undefined => {
  if (m.send) return m;
  const id = m.replyFrom ?? findProfile(m.defaultProfile)?.sendFrom[0];
  return config.mailboxes.find((x) => x.id === id);
};

/** Every address that is the owner's: every mailbox's, plus owner.ownAddresses. */
export const ownAddresses = (): Set<string> =>
  new Set([...config.mailboxes.flatMap((m) => [m.from.address, m.smtp.user]), ...config.ownExtra].filter(Boolean).map((a) => a.toLowerCase()));
