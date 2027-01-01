// Throwaway preview Worker (wrangler dev --remote, never deployed): shows what
// Rebrickable answers a request made from Cloudflare's edge, like production.
export default {
  async fetch(_req, env) {
    const out = [];
    const urls = [
      'https://rebrickable.com/api/v3/lego/sets/?page_size=1',
      'https://rebrickable.com/api/v3/lego/sets/10305-1/minifigs/?page_size=100',
      'https://cdn.rebrickable.com/media/downloads/themes.csv.gz',
    ];
    for (const u of urls) {
      for (const ua of [null, 'BricksVault/1.0 (+https://bricksvault.app)']) {
        const headers = { Accept: 'application/json' };
        if (u.includes('/api/')) headers.Authorization = `key ${env.RB}`;
        if (ua) headers['User-Agent'] = ua;
        const t = Date.now();
        try {
          const r = await fetch(u, { headers, method: u.includes('cdn.') ? 'HEAD' : 'GET' });
          const text = u.includes('cdn.') ? '' : await r.text();
          const title = (text.match(/<title[^>]*>([^<]*)/i) || [])[1] || '';
          out.push({ url: u.replace('https://', ''), ua: ua ? 'set' : 'none', status: r.status, ms: Date.now() - t,
            server: r.headers.get('server'), cfMitigated: r.headers.get('cf-mitigated'), title: title.trim(),
            body: title ? text.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 400) : text.slice(0, 80) });
        } catch (e) { out.push({ url: u, error: String(e) }); }
      }
    }
    return Response.json(out);
  },
};
