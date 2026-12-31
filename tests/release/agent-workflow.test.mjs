import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const read = path => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');
const skillPath = '.agents/skills/sidex-development/SKILL.md';
const instructions = read('AGENTS.md');
const skill = read(skillPath);

test('SideX requires multi-agent work even for small and read-only requests', () => {
  expect(instructions).toContain(skillPath);
  for (const entry of [instructions, skill]) {
    expect(entry).toMatch(/every (?:top-level )?SideX request/i);
    expect(entry).toMatch(/at least one (?:real )?subagent/i);
    expect(entry).toMatch(/small (?:changes|tasks)/i);
    expect(entry).toMatch(/read-only/i);
  }
});

test('delegation has a single owner for each file and for delivery', () => {
  expect(skill).toMatch(/one writer per file/i);
  expect(skill).toMatch(/subagents must not (?:spawn|delegate)/i);
  expect(skill).toMatch(/only the lead[^.]*commit[^.]*push/i);
});
