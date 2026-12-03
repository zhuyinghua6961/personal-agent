import type { ProfilePreferences } from './contracts.js';
import type { PromptBundle } from './prompts.js';

export async function mainSystemPrompt(bundle: PromptBundle, preferences: ProfilePreferences | undefined,
  defaults: (version: string) => Promise<PromptBundle>): Promise<string> {
  const system = bundle['system.txt'];
  if (!preferences) return system;

  const { formOfAddress, responseStyle, replyLanguage, defaultPromptVersion } = preferences;
  if (!formOfAddress && responseStyle === 'default' && replyLanguage === 'follow') return system;

  const source = bundle['profile-preferences.txt'] ? bundle : await defaults(defaultPromptVersion);
  const template = source['profile-preferences.txt'];
  const style = responseStyle === 'default' ? undefined : source[`profile-style-${responseStyle}.txt`];
  const language = replyLanguage === 'follow' ? undefined : source[`profile-language-${replyLanguage}.txt`];
  if (!template?.includes('{{preferences}}') || (responseStyle !== 'default' && !style) ||
      (replyLanguage !== 'follow' && !language)) {
    throw new Error('Profile preference prompts are unavailable.');
  }

  const data = JSON.stringify({
    formOfAddress: formOfAddress || undefined,
    responseStyle: style?.trim(),
    replyLanguage: language?.trim(),
  });
  return system.trimEnd() + '\n\n' + template.trim().replace('{{preferences}}', () => data);
}
