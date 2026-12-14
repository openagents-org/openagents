// A jam's address is on the Jam host (jam.openagents.org/<token>, /own/<slug>), which shows this
// app's pages (/jam/<token>, /jam/own/<slug>). Opened on the web app's own address, those pages
// forward to the Jam host, so nobody ends up reading or sharing the longer address.
//
// The Jam host fetches the same pages from here to show them. Those requests carry
// `x-oa-jam-host` and are answered, not forwarded.
//
// Hosts: the pairs lib/auth-bridge.ts knows ("<jam host>=<web app origin>"), from
// NEXT_PUBLIC_AUTH_BRIDGE plus the built-in one. Any other host (a preview build, localhost,
// a self-hosted app without a Jam host) forwards nothing.

const BUILT_IN = 'jam.openagents.org=https://workspace.openagents.org';

/** [jam host, web app host] pairs. */
export function jamHostPairs(value = process.env.NEXT_PUBLIC_AUTH_BRIDGE) {
  const pairs = [];
  for (const pair of `${BUILT_IN},${value || ''}`.split(',')) {
    const [host, origin] = pair.split('=').map((part) => part.trim());
    if (!host || !origin) continue;
    try {
      const url = new URL(origin);
      if (url.protocol !== 'https:' || !/^[a-z0-9.-]+$/i.test(host)) continue;
      if (!pairs.some(([known]) => known === host.toLowerCase())) pairs.push([host.toLowerCase(), url.hostname]);
    } catch { /* not an origin: ignored */ }
  }
  return pairs;
}

const escaped = (host) => host.replace(/\./g, '\\.');

export function jamHostRedirects(pairs = jamHostPairs()) {
  return pairs.flatMap(([jamHost, appHost]) => {
    const when = { has: [{ type: 'host', value: escaped(appHost) }], missing: [{ type: 'header', key: 'x-oa-jam-host' }], permanent: false };
    return [
      { source: '/jam/own/:slug([A-Za-z0-9_-]{1,64})', destination: `https://${jamHost}/own/:slug`, ...when },
      // A guest link's token: at least eight letters, digits, - or _ (never "setup", "own", "og", "p").
      { source: '/jam/:token([A-Za-z0-9_-]{8,64})', destination: `https://${jamHost}/:token`, ...when },
    ];
  });
}
