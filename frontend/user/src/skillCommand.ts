import type { Skill } from './conversations';

export const skillCommand = '/skills';

export function skillNames(skill: Skill) {
  return [skill.name, skill.id, ...(skill.id === 'generate-file' ? ['生成文件'] : [])];
}

export function readSkillCommand(prompt: string, skills: Skill[]) {
  const command = /^\s*\/skills(?:\s+|$)/u.exec(prompt);
  if (!command) return undefined;
  const args = prompt.slice(command[0].length);
  const matches = skills.flatMap((skill) => skillNames(skill)
    .filter((name) => args.slice(0, name.length).toLowerCase() === name.toLowerCase() &&
      (args.length === name.length || /\s/u.test(args[name.length])))
    .map((name) => ({ skill, length: name.length })));
  const length = Math.max(0, ...matches.map((match) => match.length));
  const candidates = matches.filter((match) => match.length === length);
  const skill = candidates[0]?.skill;
  return {
    skill: candidates.every((match) => match.skill.id === skill?.id) ? skill : undefined,
    ambiguous: candidates.some((match) => match.skill.id !== skill?.id),
    request: args.slice(length).trimStart(),
  };
}
