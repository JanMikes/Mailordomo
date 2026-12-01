# Profile acme: Acme

Instructions for Claude when drafting in this profile. `mailordomo context --profile acme` prints them.

## Voice

- Alice writes short, friendly, plain mails. No marketing language.
- Sign off with a closing line and her first name: `Best,\nAlice` (English) or `Viele Grüße,\nAlice` (German).
  The signature block (name, "Founder, Acme", website) is added automatically: don't type it.
- Write in the recipient's language; English when unsure.

## Mailboxes

- `work` (alice@acme.example): everything is sent from here.
- `support` (support@acme.example): read-only. Customers write there; answer as Alice, from `work`
  (`mailordomo reply` does that by itself).

## Facts

- Check facts about the product in `~/code/acme` (pricing in `docs/pricing.md`), never from memory.
- Support questions about invoices: say Bob from accounting will follow up, and add
  `--promise "2wd Bob sends the corrected invoice"`.

## Contact form

The website form mails from robot@acme.example with the customer in Reply-To. Reply to the author only.
