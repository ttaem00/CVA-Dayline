// Local preview addresses must never become links in a published channel pack.
export function meetServiceRoot(value, { allowLocal = false } = {}) {
  if (typeof value !== 'string' || !value) return null;
  try {
    const site = new URL(value);
    if (site.username || site.password || site.pathname !== '/' || site.search || site.hash) return null;
    const host = site.hostname.replace(/\.$/, '');
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(host);
    if (loopback && allowLocal && ['http:', 'https:'].includes(site.protocol)) return site;
    if (site.protocol !== 'https:' || !host.includes('.') || /(?:^|\.)(?:localhost|local|internal|lan|\d+)$/.test(host)) return null;
    return site;
  } catch {
    return null;
  }
}

export async function configuredMeetSite() {
  try {
    const response = await fetch('../channel-pack/streamer.config.json', { cache: 'no-cache' });
    if (response.ok) {
      const { meetServiceUrl } = await response.json();
      return meetServiceRoot(meetServiceUrl, { allowLocal: true });
    }
  } catch {
    // The offline invitation remains usable when the channel pack is unavailable.
  }
  return null;
}
