// The configuration side of scripts/install.sh (scripts/install-helper.ts) and examples/home, on scratch
// folders only: nothing here writes to ~/.claude or ~/.local/bin.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/configload.ts';
import { cleanTrigger, renderSkill, renderSkillText, SKILL_MARKER, TEMPLATE_DIR } from '../scripts/install-helper.ts';
import { foreignAddresses, REPO } from './helpers.ts';

const EXAMPLE_HOME = path.join(REPO, 'examples', 'home');
const exampleEnv = { PATH: process.env.PATH, HOME: process.env.HOME, MAILORDOMO_HOME: EXAMPLE_HOME, MAILORDOMO_ALLOW_REPO_HOME: '1', MAILORDOMO_KEYCHAIN: '0' };

test('examples/home is a valid home: two profiles share one mailbox', () => {
  const config = loadConfig({ env: exampleEnv });
  assert.equal(config.owner.name, 'Alice Example');
  assert.deepEqual(config.profiles.map((p) => p.id), ['acme', 'personal', 'garden']);
  const sharing = config.profiles.filter((p) => p.mailboxes.includes('home')).map((p) => p.id);
  assert.deepEqual(sharing, ['personal', 'garden']);
  assert.equal(config.mailboxes.find((m) => m.id === 'home')?.defaultProfile, 'personal');
  assert.deepEqual(config.cliAliases, { 'acme-mail': 'acme', 'garden-mail': 'garden' });
  // No passwords in the example: every mailbox is "not set up".
  assert.ok(config.mailboxes.every((m) => m.problem?.startsWith('not set up')));
  for (const id of ['acme', 'garden']) assert.ok(fs.existsSync(path.join(EXAMPLE_HOME, 'profiles', id, 'context.md')));
});

test('the skill template is generic and renders valid frontmatter', () => {
  const template = fs.readFileSync(path.join(TEMPLATE_DIR, 'SKILL.md'), 'utf8');
  assert.match(template, /\{\{TRIGGERS\}\}/);
  // Nothing of a real owner: no address outside the example domains, no local path.
  assert.deepEqual(foreignAddresses(template), []);
  assert.ok(!template.includes('/Users/'), 'no local path in the template');
  const text = renderSkillText(template, ['acme mail', 'note: with "quotes" # and a hash'], 'LOCAL NOTE');
  const front = text.split('\n---\n')[0];
  assert.match(front, /^---\nname: mailordomo\ndescription: /);
  const description = front.match(/description: (.*)/)![1];
  assert.ok(description.includes('"acme mail", "note - with \'quotes\' and a hash"'), description);
  assert.ok(!/:\s|\s#/.test(description));
  assert.ok(!text.includes('{{'));
  assert.ok(text.trimEnd().endsWith('LOCAL NOTE'));
  assert.equal(cleanTrigger('  check\nmy   inbox: now  '), 'check my inbox - now');
  assert.match(renderSkillText(template, []), /says "mailordomo",/);
});

test('renderSkill writes a real folder, copies <home>/skill extras, replaces only its own output', () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mailordomo-skill-test-'));
  try {
    const homeSkill = path.join(root, 'home', 'skill');
    fs.mkdirSync(homeSkill, { recursive: true });
    fs.writeFileSync(path.join(homeSkill, 'local.md'), '## Mine\n\nlocal text');
    fs.writeFileSync(path.join(homeSkill, 'helper'), '#!/bin/sh\necho hi\n', { mode: 0o755 });
    fs.writeFileSync(path.join(homeSkill, '.DS_Store'), 'x');
    const dest = path.join(root, 'skills', 'mailordomo');

    const first = renderSkill({ triggers: ['acme mail'], homeSkillDir: homeSkill, dest });
    assert.deepEqual(first, { extras: ['helper'], replaced: 'nothing' });
    assert.ok(!fs.lstatSync(dest).isSymbolicLink());
    assert.deepEqual(fs.readdirSync(dest).sort(), [SKILL_MARKER, 'SKILL.md', 'helper']);
    assert.ok(fs.statSync(path.join(dest, 'helper')).mode & 0o100, 'the helper stays executable');
    const skill = fs.readFileSync(path.join(dest, 'SKILL.md'), 'utf8');
    assert.match(skill, /"acme mail"/);
    assert.match(skill, /## Mine\n\nlocal text\n$/);

    // Re-render: replaces its own folder (a file removed from <home>/skill disappears too).
    fs.rmSync(path.join(homeSkill, 'helper'));
    assert.equal(renderSkill({ triggers: [], homeSkillDir: homeSkill, dest }).replaced, 'folder');
    assert.ok(!fs.existsSync(path.join(dest, 'helper')));

    // A symlink (the legacy install style) is replaced by a folder; its target is left alone.
    const target = path.join(root, 'repo-skill');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'SKILL.md'), 'old');
    fs.rmSync(dest, { recursive: true });
    fs.symlinkSync(target, dest);
    assert.equal(renderSkill({ triggers: [], homeSkillDir: path.join(root, 'missing'), dest }).replaced, 'symlink');
    assert.equal(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8'), 'old');

    // Someone else's folder is never replaced.
    const foreign = path.join(root, 'skills', 'foreign');
    fs.mkdirSync(foreign);
    fs.writeFileSync(path.join(foreign, 'SKILL.md'), 'theirs');
    assert.throws(() => renderSkill({ triggers: [], homeSkillDir: homeSkill, dest: foreign }), /not made by this installer/);
    assert.equal(fs.readFileSync(path.join(foreign, 'SKILL.md'), 'utf8'), 'theirs');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('install-helper info and skill run against a home (here: examples/home)', () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mailordomo-install-test-'));
  try {
    const run = (...args: string[]) => execFileSync(process.execPath, [path.join(REPO, 'scripts', 'install-helper.ts'), ...args], { env: exampleEnv, encoding: 'utf8' });
    const lines = run('info').trim().split('\n').map((l) => l.split('\t'));
    assert.deepEqual(lines, [
      ['home', EXAMPLE_HOME],
      ['data', path.join(EXAMPLE_HOME, 'data')],
      ['port', '4580'],
      ['triggers', '3'],
      ['alias', 'acme-mail', 'acme'],
      ['alias', 'garden-mail', 'garden'],
    ]);
    const dest = path.join(root, 'mailordomo');
    assert.match(run('skill', dest), /3 trigger\(s\)/);
    const skill = fs.readFileSync(path.join(dest, 'SKILL.md'), 'utf8');
    assert.match(skill, /"acme mail", "draft an acme email", "garden club mail"/);
    assert.match(skill, /Local notes/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---- scripts/install.sh and uninstall.sh end to end, on scratch folders only ----
// A copy of the repo's scripts runs with HOME and MAILORDOMO_HOME in a temp folder and fake launchctl,
// curl, pnpm, osacompile, codesign, plutil and sleep first on PATH. The fake launchctl logs every call
// and, at each one, whether the data folder has mails yet, so the test sees the order of the cutover.
// The legacy install is a made-up one (config.json install.legacy).

const FAKES: Record<string, string> = {
  launchctl: `#!/bin/bash
state="$FAKE_STATE"; mkdir -p "$state/loaded"
mails() { if [ -d "$FAKE_DATA/mails" ]; then ls -A "$FAKE_DATA/mails" | wc -l | tr -d ' '; else echo none; fi; }
skill() { if [ -e "$FAKE_SKILL" ]; then echo yes; else echo no; fi; }
cmd="$1"; shift
case "$cmd" in
  print)
    label="\${1##*/}"; f="$state/loaded/$label"
    [ -f "$f" ] || exit 113
    c="$(cat "$f")"
    case "$c" in
      stopping\\ 0) rm "$f"; echo "gone $label mails=$(mails)" >> "$state/log"; exit 113 ;;
      stopping*) echo "stopping $(( \${c#stopping } - 1 ))" > "$f"; exit 0 ;;
      *) exit 0 ;;
    esac ;;
  bootout)
    label="\${1##*/}"; f="$state/loaded/$label"
    echo "bootout $label mails=$(mails) skill=$(skill)" >> "$state/log"
    [ -f "$f" ] || exit 3
    [ "$(cat "$f")" = stuck ] || echo "stopping 2" > "$f" ;;
  bootstrap)
    label="$(basename "$2" .plist)"
    echo "bootstrap $label mails=$(mails)" >> "$state/log"
    echo running > "$state/loaded/$label" ;;
  *) echo "unexpected launchctl $cmd" >> "$state/log"; exit 1 ;;
esac
`,
  curl: '#!/bin/bash\necho "curl" >> "$FAKE_STATE/log"\n[ "$FAKE_HEALTH" = ok ]\n',
  pnpm: '#!/bin/bash\necho "pnpm mails=$(ls -A "$FAKE_DATA/mails" 2>/dev/null | wc -l | tr -d \' \')" >> "$FAKE_STATE/log"\n',
  osacompile: `#!/bin/bash
mkdir -p "$2/Contents/Resources"
cat > "$2/Contents/Info.plist" <<'P'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleName</key><string>applet</string></dict></plist>
P
`,
  codesign: '#!/bin/bash\nexit 0\n',
  plutil: '#!/bin/bash\nexit 0\n',
  sleep: '#!/bin/bash\nexit 0\n',
};

const LEGACY_LABEL = 'org.example.oldmailer';

/** A scratch machine: a repo copy, a user home with a running legacy install, and a Mailordomo home. */
function machine({ health = 'ok', stuck = false }: { health?: 'ok' | 'fail'; stuck?: boolean } = {}) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mailordomo-cutover-'));
  const repo = path.join(root, 'repo');
  for (const p of ['scripts', 'src', 'skill', 'notifier', 'bin', 'package.json']) fs.cpSync(path.join(REPO, p), path.join(repo, p), { recursive: true });
  const fakes = path.join(root, 'fakes');
  fs.mkdirSync(fakes);
  for (const [name, body] of Object.entries(FAKES)) fs.writeFileSync(path.join(fakes, name), body, { mode: 0o755 });
  const user = path.join(root, 'user');
  const state = path.join(root, 'state');
  const home = path.join(root, 'mailordomo-home');
  const data = path.join(home, 'data');
  const legacyData = path.join(root, 'old-data');
  const oldRepo = path.join(root, 'old-repo');
  const agents = path.join(user, 'Library', 'LaunchAgents');
  const skills = path.join(user, '.claude', 'skills');
  const bin = path.join(user, '.local', 'bin');

  // The legacy install: its agent running, plist, skill link, two CLI links (one named like an alias), data.
  fs.mkdirSync(path.join(state, 'loaded'), { recursive: true });
  fs.writeFileSync(path.join(state, 'log'), '');
  fs.writeFileSync(path.join(state, 'loaded', LEGACY_LABEL), stuck ? 'stuck' : 'running');
  fs.mkdirSync(agents, { recursive: true });
  fs.writeFileSync(path.join(agents, `${LEGACY_LABEL}.plist`), '<plist/>');
  fs.mkdirSync(path.join(oldRepo, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(oldRepo, 'skill'));
  fs.writeFileSync(path.join(oldRepo, 'package.json'), '{}');
  fs.writeFileSync(path.join(oldRepo, 'bin', 'old-mail.ts'), '');
  fs.mkdirSync(skills, { recursive: true });
  fs.symlinkSync(path.join(oldRepo, 'skill'), path.join(skills, 'old-mailer'));
  fs.mkdirSync(bin, { recursive: true });
  for (const name of ['acme-mail', 'oldmail']) fs.symlinkSync(path.join(oldRepo, 'bin', 'old-mail.ts'), path.join(bin, name));
  fs.mkdirSync(path.join(legacyData, 'mails'), { recursive: true });
  fs.writeFileSync(path.join(legacyData, 'mails', '000001.json'), '{"id":1}', { mode: 0o600 });
  fs.writeFileSync(path.join(legacyData, 'queue.json'), '{"paused":false}');

  // The new home, from the example, naming the legacy install.
  fs.cpSync(EXAMPLE_HOME, home, { recursive: true });
  const config = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  config.settings.MAILER_PORT = '4599';
  config.install = { legacy: { launchdLabels: [LEGACY_LABEL], skills: ['old-mailer'], cliLinks: ['acme-mail', 'oldmail'], dataDirs: [legacyData] } };
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config, null, 2));

  const env = {
    PATH: `${fakes}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: user,
    TMPDIR: process.env.TMPDIR,
    MAILORDOMO_HOME: home,
    MAILORDOMO_KEYCHAIN: '0',
    FAKE_STATE: state,
    FAKE_DATA: data,
    FAKE_SKILL: path.join(skills, 'mailordomo'),
    FAKE_HEALTH: health,
  };
  const run = (script: 'install.sh' | 'uninstall.sh') => {
    const r = spawnSync('bash', [path.join(repo, 'scripts', script)], { env, encoding: 'utf8' });
    return { status: r.status, out: `${r.stdout}`, err: `${r.stderr}` };
  };
  const log = () => fs.readFileSync(path.join(state, 'log'), 'utf8').trim().split('\n');
  return { root, repo, home, data, legacyData, oldRepo, agents, skills, bin, state, run, log, remove: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const uid = String(process.getuid?.() ?? '');

test('install.sh cutover: legacy stopped first, data copied into the empty folder, legacy retired once the server answers', () => {
  const m = machine();
  try {
    const r = m.run('install.sh');
    assert.equal(r.status, 0, `${r.out}\n${r.err}`);
    const log = m.log();
    // 1. The legacy agent is stopped before anything changed (no data folder, no skill) and waited for.
    assert.equal(log[0], `bootout ${LEGACY_LABEL} mails=none skill=no`);
    assert.equal(log[1], `gone ${LEGACY_LABEL} mails=none`);
    // 2. Then the data, then everything else; the new agent starts on the copied data.
    assert.equal(log.find((l) => l.startsWith('pnpm')), 'pnpm mails=1');
    assert.ok(log.includes('bootstrap com.mailordomo.server mails=1'), log.join('\n'));
    assert.ok(log.indexOf('bootstrap com.mailordomo.server mails=1') < log.indexOf('curl'));
    assert.equal(fs.readFileSync(path.join(m.data, 'mails', '000001.json'), 'utf8'), '{"id":1}');
    assert.equal(fs.statSync(path.join(m.data, 'mails', '000001.json')).mode & 0o777, 0o600, 'cp -Rp keeps the mode');
    assert.ok(fs.existsSync(path.join(m.data, 'queue.json')));
    assert.ok(fs.existsSync(path.join(m.legacyData, 'mails', '000001.json')), 'the legacy data stays');
    // 4. Retired: plist moved (not deleted), skill link gone (its target kept), CLI links replaced/removed.
    assert.ok(!fs.existsSync(path.join(m.agents, `${LEGACY_LABEL}.plist`)));
    assert.equal(fs.readFileSync(path.join(m.home, 'legacy-backup', `${LEGACY_LABEL}.plist`), 'utf8'), '<plist/>');
    assert.ok(!fs.existsSync(path.join(m.skills, 'old-mailer')));
    assert.ok(fs.existsSync(path.join(m.oldRepo, 'skill')));
    assert.equal(fs.readlinkSync(path.join(m.bin, 'acme-mail')), path.join(m.repo, 'bin', 'mailordomo.ts'), 'the alias replaces the legacy link of the same name');
    assert.ok(!fs.existsSync(path.join(m.bin, 'oldmail')) && !fs.lstatSync(path.join(m.bin, 'oldmail'), { throwIfNoEntry: false }));
    assert.equal(fs.readlinkSync(path.join(m.bin, 'mailordomo')), path.join(m.repo, 'bin', 'mailordomo.ts'));
    assert.ok(fs.existsSync(path.join(m.skills, 'mailordomo', 'SKILL.md')));
    assert.ok(fs.existsSync(path.join(m.agents, 'com.mailordomo.server.plist')));
    assert.match(r.out, /Stopped the legacy agent org\.example\.oldmailer/);

    // Re-running: the data folder has mails now, so nothing is copied again.
    const again = m.run('install.sh');
    assert.equal(again.status, 0, again.err);
    assert.match(again.out, /already has mails and so does the legacy .*nothing is copied/);
    assert.equal(fs.readFileSync(path.join(m.data, '.copied-from-legacy'), 'utf8').trim(), m.legacyData);

    // uninstall.sh: removes the new install (agent, plist, skill, links), keeps the home and its data.
    const u = m.run('uninstall.sh');
    assert.equal(u.status, 0, u.err);
    assert.ok(!fs.existsSync(path.join(m.agents, 'com.mailordomo.server.plist')));
    assert.ok(!fs.existsSync(path.join(m.skills, 'mailordomo')));
    assert.deepEqual(fs.readdirSync(m.bin), []);
    assert.ok(fs.existsSync(path.join(m.data, 'mails', '000001.json')));
  } finally {
    m.remove();
  }
});

test('install.sh: when the new server does not answer, the legacy items stay and the rollback is printed', () => {
  const m = machine({ health: 'fail' });
  try {
    const r = m.run('install.sh');
    assert.equal(r.status, 1);
    assert.match(r.err, /did not answer on port 4599/);
    assert.ok(r.err.includes(`launchctl bootout gui/${uid}/com.mailordomo.server`), r.err);
    assert.ok(r.err.includes(`launchctl bootstrap gui/${uid} "${path.join(m.agents, `${LEGACY_LABEL}.plist`)}"`), r.err);
    assert.ok(fs.existsSync(path.join(m.agents, `${LEGACY_LABEL}.plist`)), 'legacy plist in place');
    assert.equal(fs.readlinkSync(path.join(m.skills, 'old-mailer')), path.join(m.oldRepo, 'skill'));
    for (const name of ['acme-mail', 'oldmail']) assert.equal(fs.readlinkSync(path.join(m.bin, name)), path.join(m.oldRepo, 'bin', 'old-mail.ts'), name);
    assert.ok(!fs.existsSync(path.join(m.home, 'legacy-backup')));
    // The copy goes aside before the legacy agent starts again, or a later run would trust a stale copy.
    const back = r.err.split('\n').filter((l) => l.startsWith('  ')).map((l) => l.trim());
    assert.equal(back[0], `launchctl bootout gui/${uid}/com.mailordomo.server`);
    assert.match(back[1], new RegExp(`^mv "${m.data}" "${m.data}\\.failed-\\d{8}-\\d{6}"$`));
    assert.equal(back[2], `launchctl bootstrap gui/${uid} "${path.join(m.agents, `${LEGACY_LABEL}.plist`)}"`);

    // A second failing attempt (the legacy agent is no longer running) still says how to go back; the
    // legacy data hasn't changed since the copy, so the copy is used.
    const second = m.run('install.sh');
    assert.equal(second.status, 1);
    assert.match(second.out, /assuming it was migrated already/);
    assert.ok(second.err.includes(`launchctl bootstrap gui/${uid} "${path.join(m.agents, `${LEGACY_LABEL}.plist`)}"`), second.err);

    // The owner went back without moving the copy aside, and the legacy install wrote mail since: the next
    // run refuses the stale copy before it stops or changes anything.
    fs.writeFileSync(path.join(m.state, 'loaded', LEGACY_LABEL), 'running');
    fs.writeFileSync(path.join(m.legacyData, 'mails', '000002.json'), '{"id":2}');
    fs.writeFileSync(path.join(m.state, 'log'), '');
    const stale = m.run('install.sh');
    assert.equal(stale.status, 1);
    assert.match(stale.err, /changed after it was copied .* so that copy is stale/);
    assert.deepEqual(m.log(), [''], 'launchctl was never called');
    assert.ok(!fs.existsSync(path.join(m.data, 'mails', '000002.json')));
  } finally {
    m.remove();
  }
});

test('install.sh copies only into an empty data folder, and stops before copying when the legacy agent will not stop', () => {
  // A data folder without mails but with something in it: refused before anything is stopped or changed.
  const notEmpty = machine();
  try {
    fs.mkdirSync(path.join(notEmpty.data, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(notEmpty.data, 'logs', 'server.log'), 'x');
    const r = notEmpty.run('install.sh');
    assert.equal(r.status, 1);
    assert.match(r.err, /has no mails but isn't empty/);
    assert.deepEqual(notEmpty.log(), [''], 'launchctl was never called');
    assert.ok(!fs.existsSync(path.join(notEmpty.data, 'mails')));
  } finally {
    notEmpty.remove();
  }
  // Both have mails: assumed migrated, nothing copied.
  const migrated = machine();
  try {
    fs.mkdirSync(path.join(migrated.data, 'mails'), { recursive: true });
    fs.writeFileSync(path.join(migrated.data, 'mails', '000007.json'), '{"id":7}');
    const r = migrated.run('install.sh');
    assert.equal(r.status, 0, r.err);
    assert.match(r.out, /assuming it was migrated already; nothing is copied/);
    assert.deepEqual(fs.readdirSync(path.join(migrated.data, 'mails')), ['000007.json']);
    assert.ok(!fs.existsSync(path.join(migrated.data, 'queue.json')));
  } finally {
    migrated.remove();
  }
  // A legacy agent that doesn't go away: nothing is copied or installed, the rollback is printed.
  const stuck = machine({ stuck: true });
  try {
    const r = stuck.run('install.sh');
    assert.equal(r.status, 1);
    assert.match(r.err, /org\.example\.oldmailer is still running after 90 s/);
    assert.match(r.err, /launchctl bootstrap/);
    assert.ok(!fs.existsSync(stuck.data));
    assert.ok(!fs.existsSync(path.join(stuck.agents, 'com.mailordomo.server.plist')));
    assert.ok(!fs.existsSync(path.join(stuck.skills, 'mailordomo')));
  } finally {
    stuck.remove();
  }
});
