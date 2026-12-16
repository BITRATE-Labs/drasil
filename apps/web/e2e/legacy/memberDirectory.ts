// Explicit legacy test-build boundary. The fixture IDs are not Discord snowflakes.
import { fixtureMemberProfile } from '@/lib/memberProfileFixtures';
import { memberCard } from '@/lib/memberCard';
import type { PersonResult } from '../../lib/memberDirectory';

export async function loadDiscordPerson(guildId: string, userId: string): Promise<PersonResult> {
  const history = fixtureMemberProfile(guildId, userId);
  if (!history) return { kind: 'not_found' };
  return {
    kind: 'ready',
    history,
    card: memberCard(guildId, userId, history.identity, null, history, history.presenceState),
  };
}
