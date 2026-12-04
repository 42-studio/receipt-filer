// A Worker with Static Assets runs behind Cloudflare's assets router, which does not pass ctx.access on.
// So in production the Worker checks the JWT that Access signs and adds to every request it lets through.
// https://developers.cloudflare.com/workers/configuration/cloudflare-access/#ctxaccess-limitations

export type Certs = (url: string) => Promise<{ keys: (JsonWebKey & { kid?: string })[] }>;

export const fetchCerts: Certs = async (url) => {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Access certs: HTTP ${res.status}`);
  return res.json();
};

const KEYS_FOR_MS = 60 * 60 * 1000;
let cached: { url: string; at: number; keys: (JsonWebKey & { kid?: string })[] } | null = null;

async function keyFor(url: string, kid: string, certs: Certs, now: number) {
  const find = () => cached?.url === url && now - cached.at < KEYS_FOR_MS ? cached.keys.find((k) => k.kid === kid) : undefined;
  // Access rotates its keys, so an unknown kid fetches the list again once.
  if (!find()) cached = { url, at: now, keys: (await certs(url)).keys };
  return find();
}

const bytes = (b64url: string) => Uint8Array.from(atob(b64url.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const json = (b64url: string) => JSON.parse(new TextDecoder().decode(bytes(b64url)));

/** The email in a valid Access JWT for this team and application, or undefined. Throws only on bad input. */
export async function accessJwtEmail(token: string, team: string, aud: string, certs: Certs = fetchCerts, now = Date.now()): Promise<string | undefined> {
  const parts = token.split(".");
  if (parts.length !== 3 || !team || !aud) return undefined;
  const [h, p, s] = parts as [string, string, string];
  const header = json(h);
  if (header.alg !== "RS256" || typeof header.kid !== "string") return undefined;
  const jwk = await keyFor(`${team}/cdn-cgi/access/certs`, header.kid, certs, now);
  if (!jwk) return undefined;
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  if (!(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, bytes(s), new TextEncoder().encode(`${h}.${p}`)))) return undefined;
  const claims = json(p);
  const auds: unknown[] = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== team || !auds.includes(aud)) return undefined;
  if (typeof claims.exp !== "number" || claims.exp * 1000 <= now) return undefined;
  if (typeof claims.nbf === "number" && claims.nbf * 1000 > now + 60_000) return undefined;
  return typeof claims.email === "string" ? claims.email : undefined;
}
