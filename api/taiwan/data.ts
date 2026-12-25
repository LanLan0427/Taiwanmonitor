/**
 * Taiwan Data API Proxy - Vercel Edge Function
 * Sources and parsing live in ./_sources so the Vite dev server serves the same data.
 */
import { cacheTtlMs, loadTaiwanData } from './_sources';

export const config = { runtime: 'edge' };

export default async function handler(req: Request): Promise<Response> {
    const type = new URL(req.url).searchParams.get('type') || 'power';
    // The VITE_ names are only read here, server-side, for deployments that still use them.
    const data = await loadTaiwanData(type, {
        cwaKey: process.env.CWA_API_KEY || process.env.VITE_CWA_API_KEY,
        moenvKey: process.env.MOENV_API_KEY || process.env.VITE_MOENV_API_KEY,
    });

    return new Response(JSON.stringify(data), {
        headers: {
            'Content-Type': 'application/json',
            'Cache-Control': data.error ? 'no-store' : `s-maxage=${cacheTtlMs(type) / 1000}, stale-while-revalidate=60`,
            'Access-Control-Allow-Origin': '*',
        },
    });
}
