import { NextResponse } from 'next/server';
import { DiscordApiError } from '@/lib/discordApi';
import { listServerDestinations } from '@/lib/serverNavigation';
import { getCurrentAdminSession, getCurrentDiscordToken } from '@/lib/session';

const headers = { 'Cache-Control': 'private, no-store' };

// Discover destinations only. Each workspace verifies its own permissions on entry.
export async function GET(): Promise<NextResponse> {
  try {
    const [session, token] = await Promise.all([
      getCurrentAdminSession(),
      getCurrentDiscordToken(),
    ]);
    if (!session || !token) return new NextResponse(null, { status: 401, headers });
    const guilds = await listServerDestinations(session, token);
    // The compact switcher only shows icons. Banners belong to the full directory.
    const destinations = guilds.map(({ id, name, icon, readiness }) => ({
      id,
      name,
      icon,
      readiness,
    }));
    return NextResponse.json(destinations, { headers });
  } catch (error) {
    const denied =
      error instanceof DiscordApiError && (error.status === 401 || error.status === 403);
    return new NextResponse(null, { status: denied ? 401 : 503, headers });
  }
}
