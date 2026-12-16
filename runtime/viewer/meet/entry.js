// Keep saved invitations, offline exports and public calendar archives on their original route.
const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
let destination;
if (loopback && !location.hash && !document.querySelector('meta[content="static-json"]')) {
  const { configuredMeetSite } = await import('./service-address.js');
  destination = await configuredMeetSite();
}
if (destination) {
  location.replace(destination.href);
} else {
  await import('../collab-meet-core.js');
  await import('./meet.js');
}
