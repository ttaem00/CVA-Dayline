const params = new URLSearchParams(location.search);
if (params.get('tab') === 'collab' && !params.has('event') && !params.has('broadcast')) {
  const { configuredMeetSite } = await import('../meet/service-address.js');
  const destination = await configuredMeetSite();
  location.replace(destination?.href || new URL('../meet/#offline', location.href).href);
} else {
  await import('./studio-local.js');
}
