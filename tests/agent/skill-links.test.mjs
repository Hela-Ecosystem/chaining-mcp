// Skill content never comes from outside the skill, whatever links it contains.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SkillDiscovery } from './.dist/skills/skill-discovery.js';

const SECRET = 'synthetic-private-text';

function fixture(t) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'mitosis-skills-')));
  const saved = process.env.MITOSIS_TRUSTED_SKILL_ROOTS;
  delete process.env.MITOSIS_TRUSTED_SKILL_ROOTS;
  t.after(() => {
    if (saved === undefined) delete process.env.MITOSIS_TRUSTED_SKILL_ROOTS; else process.env.MITOSIS_TRUSTED_SKILL_ROOTS = saved;
    rmSync(root, { recursive: true, force: true });
  });
  const skill = (base, name) => {
    const dir = path.join(root, base, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: d\n---\nbody of ${name}`);
    return dir;
  };
  mkdirSync(path.join(root, 'outside'));
  writeFileSync(path.join(root, 'outside', 'secret.txt'), SECRET);
  return { root, skill, skills: path.join(root, 'skills'), secret: path.join(root, 'outside', 'secret.txt') };
}

test('inner links, dangling links and large files are neither listed nor read', (t) => {
  const { root, skill, skills, secret } = fixture(t);
  const dir = skill('skills', 'plain');
  mkdirSync(path.join(dir, 'docs'));
  writeFileSync(path.join(dir, 'docs', 'ok.md'), 'fine');
  symlinkSync(secret, path.join(dir, 'file-link'));
  symlinkSync(path.join(root, 'outside'), path.join(dir, 'dir-link'));
  symlinkSync(path.join(root, 'nowhere'), path.join(dir, 'dangling'));
  writeFileSync(path.join(dir, 'large.bin'), Buffer.alloc(500_000));
  const discovery = new SkillDiscovery();
  assert.deepEqual(discovery.scan([skills])[0].files.sort(), ['SKILL.md', 'docs/ok.md']);
  assert.equal(discovery.get('plain', [skills], 'docs/ok.md').content, 'fine');
  for (const file of ['file-link', 'dir-link/secret.txt', 'dangling', 'large.bin']) {
    assert.equal(discovery.lookup('plain', [skills], file).ok, false, file);
  }
});

test('a file swapped for a link after the scan is refused despite the cache', (t) => {
  const { root, skill, skills, secret } = fixture(t);
  const dir = skill('skills', 'swap');
  mkdirSync(path.join(dir, 'docs'));
  writeFileSync(path.join(dir, 'docs', 'secret.txt'), 'harmless');
  const discovery = new SkillDiscovery();
  discovery.scan([skills]);
  unlinkSync(path.join(dir, 'SKILL.md'));
  symlinkSync(secret, path.join(dir, 'SKILL.md'));
  renameSync(path.join(dir, 'docs'), path.join(root, 'old-docs'));
  symlinkSync(path.join(root, 'outside'), path.join(dir, 'docs'));
  for (const file of ['SKILL.md', 'docs/secret.txt']) {
    const result = discovery.lookup('swap', [skills], file);
    assert.equal(result.ok, false, file);
    assert.ok(!JSON.stringify(result).includes(SECRET));
  }
});

test('a linked SKILL.md is skipped with a reason', (t) => {
  const { skill, skills, secret } = fixture(t);
  const dir = skill('skills', 'masked');
  unlinkSync(path.join(dir, 'SKILL.md'));
  symlinkSync(secret, path.join(dir, 'SKILL.md'));
  const discovery = new SkillDiscovery();
  assert.deepEqual(discovery.scan([skills]), []);
  const [failure] = discovery.parseFailures();
  assert.equal(failure.skill, 'masked');
  assert.match(failure.reason, /symlink/);
  assert.ok(!failure.reason.includes(SECRET));
});

test('top-level links work only into a configured or trusted root', (t) => {
  const { root, skill, skills } = fixture(t);
  const canonical = skill('canonical', 'shared');
  mkdirSync(skills);
  symlinkSync(canonical, path.join(skills, 'shared'));
  const discovery = new SkillDiscovery();
  assert.deepEqual(discovery.scan([skills]), []);
  assert.match(discovery.parseFailures()[0].reason, /MITOSIS_TRUSTED_SKILL_ROOTS/);

  process.env.MITOSIS_TRUSTED_SKILL_ROOTS = path.join(root, 'canon');
  mkdirSync(path.join(root, 'canon'));
  assert.deepEqual(discovery.scan([skills]), [], 'a name prefix is not containment');

  process.env.MITOSIS_TRUSTED_SKILL_ROOTS = path.join(root, 'canonical');
  assert.deepEqual(discovery.scan([skills]).map((s) => s.name), ['shared']);
  assert.match(discovery.get('shared', [skills]).content, /body of shared/);
  delete process.env.MITOSIS_TRUSTED_SKILL_ROOTS;

  const alias = path.join(root, 'alias');
  symlinkSync(path.join(root, 'canonical'), alias);
  assert.deepEqual(new SkillDiscovery().scan([alias]).map((s) => s.name), ['shared'], 'the configured directory may itself be a link');
  assert.deepEqual(new SkillDiscovery().scan([skills, path.join(root, 'canonical')]).map((s) => s.name), ['shared']);
});
