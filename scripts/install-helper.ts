#!/usr/bin/env node
// The parts of scripts/install.sh that need the configuration, in one place so they can be tested
// against scratch folders:
//
//   node scripts/install-helper.ts info           validates <home>/config.json (Keychain not asked) and
//                                                 prints tab-separated lines for install.sh: home, data,
//                                                 port, triggers, one "alias<TAB>name<TAB>profile" each, and
//                                                 the previous install to replace (config.json install.legacy):
//                                                 legacy-label, legacy-skill, legacy-cli, legacy-data lines
//   node scripts/install-helper.ts skill <dest>   renders the Claude Code skill into <dest> (a real folder):
//                                                 skill/mailordomo/SKILL.md with the triggers from config.json
//                                                 "skill.triggers", plus <home>/skill/local.md appended, plus
//                                                 every other file of <home>/skill/ copied next to it
//
// Prints no secret: only paths, the port, alias and legacy names, and counts.
import fs from 'node:fs';
import path from 'node:path';
import { ConfigError, loadConfig, ROOT } from '../src/configload.ts';

/** Written into a rendered skill folder, so a re-install knows the folder is its own to replace. */
export const SKILL_MARKER = '.mailordomo-skill';
export const TEMPLATE_DIR = path.join(ROOT, 'skill', 'mailordomo');

/**
 * A trigger as it goes into the frontmatter's one-line description (a plain YAML scalar): one line,
 * double quotes as single ones, and no ": " or " #", which would end the scalar or start a comment.
 */
export function cleanTrigger(trigger: string): string {
  return trigger.replace(/\s+/g, ' ').trim().replaceAll('"', "'").replace(/:(\s|$)/g, ' -$1').replace(/\s#/g, ' ').replace(/\s+/g, ' ').trim();
}

export function renderSkillText(template: string, triggers: string[], localMd?: string): string {
  const cleaned = triggers.map(cleanTrigger).filter(Boolean);
  const list = (cleaned.length ? cleaned : ['mailordomo']).map((t) => `"${t}"`).join(', ');
  let text = template.replaceAll('{{TRIGGERS}}', list);
  const description = text.match(/^---\n(?:.*\n)*?description: (.*)\n/);
  if (!description) throw new Error('The skill template has no one-line "description:" in its frontmatter');
  if (/:\s|\s#/.test(description[1])) throw new Error('The rendered skill description contains ": " or " #", which YAML would misread');
  if (localMd?.trim()) text = `${text.trimEnd()}\n\n<!-- Below: <home>/skill/local.md, added by scripts/install.sh -->\n\n${localMd.trim()}\n`;
  return text;
}

export interface RenderOptions {
  /** Folder with the template SKILL.md (default: skill/mailordomo in the repo). */
  templateDir?: string;
  triggers: string[];
  /** <home>/skill: local.md and extra files; may be missing. */
  homeSkillDir: string;
  /** Where the skill goes, e.g. ~/.claude/skills/mailordomo. */
  dest: string;
}

/** Renders the skill into a temporary folder next to `dest`, then swaps it in. Returns the copied extra files. */
export function renderSkill({ templateDir = TEMPLATE_DIR, triggers, homeSkillDir, dest }: RenderOptions): { extras: string[]; replaced: 'nothing' | 'folder' | 'symlink' } {
  const template = fs.readFileSync(path.join(templateDir, 'SKILL.md'), 'utf8');
  const localFile = path.join(homeSkillDir, 'local.md');
  const local = fs.existsSync(localFile) ? fs.readFileSync(localFile, 'utf8') : undefined;
  const text = renderSkillText(template, triggers, local);

  let replaced: 'nothing' | 'folder' | 'symlink' = 'nothing';
  const existing = fs.lstatSync(dest, { throwIfNoEntry: false });
  if (existing && !existing.isSymbolicLink()) {
    if (!existing.isDirectory() || !fs.existsSync(path.join(dest, SKILL_MARKER))) {
      throw new Error(`${dest} exists and was not made by this installer (no ${SKILL_MARKER} in it); move it away first`);
    }
  }

  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp-${process.pid}`;
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp);
  fs.writeFileSync(path.join(tmp, 'SKILL.md'), text);
  fs.writeFileSync(path.join(tmp, SKILL_MARKER), 'Rendered by scripts/install.sh from the Mailordomo repo and <home>/skill/. Edits here are overwritten on the next install.\n');
  const extras: string[] = [];
  if (fs.existsSync(homeSkillDir)) {
    for (const name of fs.readdirSync(homeSkillDir).sort()) {
      if (name === 'local.md' || name === 'SKILL.md' || name.startsWith('.')) continue;
      fs.cpSync(path.join(homeSkillDir, name), path.join(tmp, name), { recursive: true, preserveTimestamps: true });
      extras.push(name);
    }
  }

  if (existing?.isSymbolicLink()) {
    fs.unlinkSync(dest);
    replaced = 'symlink';
  } else if (existing) {
    fs.rmSync(dest, { recursive: true });
    replaced = 'folder';
  }
  fs.renameSync(tmp, dest);
  return { extras, replaced };
}

function main() {
  const [command, dest] = process.argv.slice(2);
  // Install validates the configuration, nothing more: the Keychain isn't asked.
  const config = loadConfig({ env: { ...process.env, MAILORDOMO_KEYCHAIN: '0' } });
  if (command === 'info') {
    const lines = [
      ['home', config.home],
      ['data', config.dataDir],
      ['port', String(config.port)],
      ['triggers', String(config.skill.triggers.length)],
      ...Object.entries(config.cliAliases).map(([alias, profile]) => ['alias', alias, profile]),
      ...config.install.legacy.launchdLabels.map((l) => ['legacy-label', l]),
      ...config.install.legacy.skills.map((n) => ['legacy-skill', n]),
      ...config.install.legacy.cliLinks.map((n) => ['legacy-cli', n]),
      ...config.install.legacy.dataDirs.map((d) => ['legacy-data', d]),
    ];
    if (lines.some((l) => l.some((v) => /[\t\n]/.test(v)))) throw new ConfigError('A path or alias contains a tab or newline');
    console.log(lines.map((l) => l.join('\t')).join('\n'));
    return;
  }
  if (command === 'skill' && dest) {
    const target = path.resolve(dest);
    const { extras, replaced } = renderSkill({ triggers: config.skill.triggers, homeSkillDir: path.join(config.home, 'skill'), dest: target });
    console.log(`Skill rendered to ${target}${replaced === 'nothing' ? '' : ` (replaced the previous ${replaced})`}: ${config.skill.triggers.length} trigger(s)${extras.length ? `, extra files: ${extras.join(', ')}` : ''}`);
    return;
  }
  throw new Error('Usage: node scripts/install-helper.ts info | skill <dest>');
}

// Run as a script (not imported by a test). import.meta.main would need Node 24.2; the minimum is 23.6.
const isMain = !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(import.meta.filename);
if (isMain) {
  try {
    main();
  } catch (err) {
    console.error(`install-helper: ${(err as Error).message}`);
    process.exit(1);
  }
}
