/**
 * This deployment's public origin, for absolute links in social previews.
 * Comes from configuration, never the request's Host header, which clients control.
 * Set SITE_URL when the site is not on Vercel or uses another canonical domain.
 */
export function getSiteOrigin() {
  if (process.env.SITE_URL) return new URL(process.env.SITE_URL).origin;
  const host = process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL;
  return host ? `https://${host}` : 'http://localhost:3000';
}
