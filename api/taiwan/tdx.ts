/**
 * TDX API Proxy - Vercel Edge Function
 * Fetching and parsing live in ./_tdx so the Vite dev server serves the same data.
 */
import { loadTdx } from './_tdx';

export const config = { runtime: 'edge' };

export default async function handler(req: Request): Promise<Response> {
    const type = new URL(req.url).searchParams.get('type') || 'tra';
    const { data, maxAge } = await loadTdx(type, {
        clientId: process.env.TDX_CLIENT_ID || process.env.VITE_TDX_CLIENT_ID,
        clientSecret: process.env.TDX_CLIENT_SECRET || process.env.VITE_TDX_CLIENT_SECRET,
    });

    return new Response(JSON.stringify(data), {
        headers: {
            'Content-Type': 'application/json',
            // s-maxage: visitors share the CDN copy instead of each spending TDX requests
            'Cache-Control': maxAge > 0 ? `s-maxage=${maxAge}, stale-while-revalidate=60` : 'no-store',
            'Access-Control-Allow-Origin': '*',
        },
    });
}
