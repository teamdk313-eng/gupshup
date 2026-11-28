interface Env {
  TURN_KEY_ID?: string;
  TURN_API_TOKEN?: string;
  SUPABASE_URL?: string;
  SUPABASE_PUBLISHABLE_KEY?: string;
}

export async function onRequestGet({ request, env }: { request: Request; env: Env }): Promise<Response> {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': new URL(request.url).origin,
    'Vary': 'Origin',
  };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers });

  const authorization = request.headers.get('Authorization') || '';
  const accessToken = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
  if (!accessToken || !env.SUPABASE_URL || !env.SUPABASE_PUBLISHABLE_KEY) {
    return json({ error: 'Please sign in before starting a call.' }, 401);
  }
  const authCheck = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: env.SUPABASE_PUBLISHABLE_KEY, Authorization: `Bearer ${accessToken}` },
  });
  if (!authCheck.ok) return json({ error: 'Your session has expired. Please sign in again.' }, 401);

  if (!env.TURN_KEY_ID || !env.TURN_API_TOKEN) {
    return json({ error: 'Call relay is not configured on the server yet.' }, 503);
  }

  try {
    const response = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.TURN_KEY_ID)}/credentials/generate-ice-servers`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.TURN_API_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ttl: 86400 }),
      },
    );
    if (!response.ok) {
      const details = await response.text();
      console.error('TURN credential generation failed:', response.status, details.slice(0, 500));
      return json({ error: 'Could not prepare a secure call connection. Please try again.' }, 502);
    }

    const data = await response.json() as { iceServers?: RTCIceServer[] };
    const iceServers = (data.iceServers ?? []).map((server) => ({
      ...server,
      urls: Array.isArray(server.urls)
        ? server.urls.filter((url) => !/:(53)(\?|$)/.test(url))
        : typeof server.urls === 'string' && !/:(53)(\?|$)/.test(server.urls)
          ? server.urls
          : [],
    })).filter((server) => Array.isArray(server.urls) ? server.urls.length > 0 : Boolean(server.urls));

    if (!iceServers.length) return json({ error: 'The call relay returned no usable servers.' }, 502);
    return json({ iceServers });
  } catch (error) {
    console.error('TURN endpoint error:', error);
    return json({ error: 'Call connection setup failed. Please try again.' }, 500);
  }
}
