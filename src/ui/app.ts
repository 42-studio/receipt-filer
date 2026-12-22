import { Hono, type Context } from "hono";
import { addEvent, deleteReceipt, getReceipt, getSetting, listEvents, listFiles, listReceipts, mergeInto, pin, releaseClaim, unpin, updateReceipt, usedLines, type Receipt, type State, type StoredFile } from "../db";
import { storeReceipt } from "../email/handler";
import { receiptType } from "../email/parse";
import { MANUAL_MATCH_DAYS, MAX_FILE_BYTES, type Env } from "../env";
import * as freeagent from "../freeagent/client";
import { FreeAgentAuthError, FreeAgentUnavailable } from "../freeagent/client";
import { rateToGbp } from "../match/fx";
import { decide } from "../match/matcher";
import { runMatcher } from "../match/run";
import { readReceipt } from "../read/reader";
import { accessJwtEmail, fetchCerts, type Certs } from "./access";
import type { Action, EmailInfo, Stage, FileInfo, ListResponse, MatchResponse, MergeResponse, ReceiptDetail, ReceiptResponse, ReceiptRow, SettingsResponse, Tone, UploadResponse } from "./api-types";

export interface AppDeps {
  fa: Pick<typeof freeagent, "listBankLines" | "getBankLine" | "authoriseUrl" | "exchangeCode" | "isConnected">;
  read: (env: Env, receiptId: string) => Promise<void>;
  runMatcher: (env: Env, receiptId: string) => Promise<void>;
  rate: typeof rateToGbp;
  certs: Certs;
}

const defaults: AppDeps = { fa: freeagent, read: (env, id) => readReceipt(env, id), runMatcher: (env, id) => runMatcher(env, {}, id), rate: rateToGbp, certs: fetchCerts };

// The table under "Receipt states" in the design. It is binding.
const ACTIONS: Record<State, Action[]> = {
  reading: ["delete"], // it can sit here for up to a day when the model is down
  could_not_read: ["match", "retry", "merge", "delete"],
  duplicate: ["delete"], // its files are already stored on another receipt
  waiting_payment: ["match", "retry", "merge", "delete"],
  needs_choice: ["match", "merge", "delete"],
  waiting_explanation: ["match", "merge", "delete"],
  filed: ["delete"],
  failed: ["match", "retry", "merge", "delete"],
};
// A receipt can take another's files only in a state that can merge; the files are attached with its own when it is filed.
const MERGE_STATES = (Object.keys(ACTIONS) as State[]).filter((s) => ACTIONS[s].includes("merge"));
const STATE_LABEL: Record<State, string> = {
  reading: "Reading", could_not_read: "Could not read", duplicate: "Duplicate", waiting_payment: "Waiting for payment",
  needs_choice: "Needs your choice", waiting_explanation: "Matched, waiting for explanation", filed: "Filed", failed: "Failed",
};
// The one action each state asks of you, shown as its button; the rest of `ACTIONS` go in its menu.
// States not listed need nothing: they move on by themselves.
const PRIMARY: Partial<Record<State, { action: Action; label: string }>> = {
  failed: { action: "retry", label: "Retry" },
  could_not_read: { action: "match", label: "Match by hand" },
  needs_choice: { action: "match", label: "Choose bank line" },
  duplicate: { action: "delete", label: "Delete" },
};
const STAGE: Record<State, Stage> = {
  reading: "reading", could_not_read: "needs_you", needs_choice: "needs_you", failed: "needs_you",
  waiting_payment: "waiting", waiting_explanation: "waiting", filed: "filed", duplicate: "duplicate",
};
const STATE_TONE: Record<State, Tone> = {
  reading: "info", could_not_read: "warn", duplicate: "neutral", waiting_payment: "info",
  needs_choice: "warn", waiting_explanation: "info", filed: "ok", failed: "bad",
};
const REASON_LABEL: Record<string, string> = {
  no_attachment: "no receipt file", file_too_large: "file too large", unreadable_file: "file could not be read", no_total: "no total found", zero_total: "zero total",
};
const SAFE_TYPES = new Set(["application/pdf", "image/png", "image/jpeg", "image/gif", "image/webp", "image/heic", "image/heif"]);
const DAY_MS = 86_400_000;
const STATE_TTL_MS = 600_000;
// script-src 'self' runs only the built bundle; style-src keeps 'unsafe-inline' for the style attributes Radix sets.
const CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; frame-src 'self'; connect-src 'self'; manifest-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

const money = (minor: number | null, currency: string | null) => {
  if (minor === null) return "–";
  const abs = Math.abs(minor);
  const units = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ","); // 12,345,678
  return `${currency ? `${currency} ` : ""}${minor < 0 ? "-" : ""}${units}.${String(abs % 100).padStart(2, "0")}`;
};
const receiptDay = (r: Receipt) => r.receiptDate ?? r.emailDate?.slice(0, 10) ?? r.receivedAt.slice(0, 10);

// "Fwd: Re: Your order" names the receipt "Your order": the forwarding prefixes say nothing about it.
const titleOf = (r: Receipt) => (r.supplier && r.item ? `${r.supplier}: ${r.item}` : r.supplier) || r.subject?.replace(/^(?:\s*(?:fwd?|fw|re)\s*:)+\s*/i, "") || r.subject || "(no subject)";
/** The rivals still open and mergeable, looked up in `pool`; none once this receipt itself cannot merge. */
const sameLineOf = (r: Receipt, pool: Receipt[]): ReceiptRow["sameLine"] =>
  !ACTIONS[r.state].includes("merge") ? [] : pool
    .filter((o) => r.rivals.includes(o.id) && ACTIONS[o.state].includes("merge"))
    .map((o) => ({ id: o.id, title: titleOf(o) }));

const row = (r: Receipt, sameLine: ReceiptRow["sameLine"] = []): ReceiptRow => ({
  id: r.id, title: titleOf(r), subject: r.subject, supplier: r.supplier,
  amount: money(r.totalMinor, r.currency), received: r.receivedAt.slice(0, 10),
  state: r.state, stateLabel: STATE_LABEL[r.state], tone: STATE_TONE[r.state], stage: STAGE[r.state],
  reason: r.reason ? (REASON_LABEL[r.reason] ?? r.reason) : null, actions: ACTIONS[r.state],
  // Another receipt on the same bank line makes it one question, "same purchase?", with these two answers.
  primary: sameLine.length ? { action: "merge", label: "Yes, merge" } : (PRIMARY[r.state] ?? null),
  matchLabel: sameLine.length ? "No, pick a line" : r.state === "waiting_explanation" ? "Change bank line" : "Match by hand", duplicateOf: r.duplicateOf,
  totalMinor: r.totalMinor, currency: r.currency, filedAt: r.filedAt, pinnedBy: r.pinnedBy, sameLine,
  source: r.sender === null ? "upload" : "email", // every email receipt has its sender, even one that could not be parsed
});
const detail = (r: Receipt, sameLine: ReceiptRow["sameLine"] = []): ReceiptDetail => ({
  ...row(r, sameLine), receiptDate: r.receiptDate, confidence: r.confidence === null ? null : `${r.confidence.toFixed(2)} (${r.inputKind ?? "?"})`,
  sender: r.sender, pinnedLine: r.pinnedLine, filed: r.state === "filed",
});

const fileInfos = (r: Receipt, files: StoredFile[]): FileInfo[] => {
  const filed = r.state === "filed"; // the stored copies are removed after filing
  return files.map((f) => ({
    id: f.id, filename: f.filename, contentType: f.contentType, size: f.size,
    url: filed ? null : `/api/receipts/${r.id}/files/${f.id}`,
    preview: filed ? null : f.contentType === "application/pdf" ? "pdf" : f.contentType.startsWith("image/") && !f.contentType.includes("hei") ? "image" : null,
  }));
};
const emailInfo = (r: Receipt): EmailInfo => ({ from: r.sender, subject: r.subject, date: r.emailDate, bodyUrl: r.body ? `/api/receipts/${r.id}/body` : null, bodyIsHtml: r.bodyIsHtml });
// The email body is untrusted: no script, no same origin, no network (remote images stay blank), framed only by this app.
const BODY_CSP = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; frame-ancestors 'self'";

/** The line URL, normalised, when it is a bank transaction under the FreeAgent base URL; otherwise null. */
function ownLine(env: Env, raw: string): string | null {
  try {
    const base = new URL(env.FREEAGENT_BASE_URL).href.replace(/\/$/, "");
    const u = new URL(raw);
    if (u.search || u.hash || u.username || u.password) return null;
    const rest = u.href.startsWith(`${base}/bank_transactions/`) ? u.href.slice(`${base}/bank_transactions/`.length) : "";
    return /^\d+$/.test(rest) ? u.href : null;
  } catch {
    return null;
  }
}

const hex = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, "0")).join("");

export function createApp(partial: Partial<AppDeps> = {}) {
  const d: AppDeps = { ...defaults, ...partial };
  const app = new Hono<{ Bindings: Env }>();
  type C = Context<{ Bindings: Env }>;
  type Status = 400 | 404 | 409 | 503 | 500;
  const fail = (c: C, status: Status, error: string) => c.json({ error }, status);

  // The signed-in person comes from ctx.access when Cloudflare provides it (wrangler dev, tests), else from the
  // Access JWT, which production needs because the assets router drops ctx.access (see ./access.ts).
  // No valid identity means Access did not authenticate this request.
  // This runs before everything, the UI's static files included (run_worker_first).
  app.use("*", async (c, next) => {
    const owner = c.env.OWNER_EMAIL?.trim().toLowerCase();
    let email: string | undefined;
    try {
      const access = (c.executionCtx as ExecutionContext).access;
      const jwt = c.req.header("Cf-Access-Jwt-Assertion");
      email = access ? (await access.getIdentity())?.email : jwt ? await accessJwtEmail(jwt, c.env.ACCESS_TEAM_DOMAIN, c.env.ACCESS_AUD, d.certs) : undefined;
      email = email?.trim().toLowerCase();
    } catch (e) {
      console.error("owner check", e);
      email = undefined;
    }
    if (!owner || email !== owner) return c.text("Forbidden", 403);
    if (c.req.method !== "GET" && c.req.method !== "HEAD" && c.req.header("Origin") !== new URL(c.req.url).origin) return c.text("Forbidden", 403);
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
  });

  app.onError((e, c) => {
    if (e instanceof FreeAgentAuthError) return fail(c, 503, "FreeAgent needs a new sign-in. Connect it again on the Settings page.");
    if (e instanceof FreeAgentUnavailable) return fail(c, 503, "FreeAgent could not be reached. Try again in a few minutes.");
    console.error("request failed", e);
    return fail(c, 500, "Something went wrong. The error is in the Worker log.");
  });

  app.get("/health", (c) => c.text("ok"));

  app.get("/api/receipts", async (c) => {
    const all = await listReceipts(c.env.DB);
    return c.json({ receipts: all.map((r) => row(r, sameLineOf(r, all))) } satisfies ListResponse);
  });

  // One file per request, so a big batch cannot time out and one refused file does not stop the rest.
  // The same types and size limit as an email attachment; no logo filter, as the owner picked this file.
  app.post("/api/receipts", async (c) => {
    const file = (await c.req.parseBody().catch(() => ({} as Record<string, unknown>))).file;
    if (!(file instanceof File)) return fail(c, 400, "Choose a file to upload.");
    const name = file.name.trim() || "upload";
    const type = receiptType({ filename: name, contentType: file.type || "application/octet-stream" });
    if (!type) return fail(c, 400, `${name} is not a PDF or an image. Upload a PDF, JPEG, PNG, GIF, WebP or HEIC file.`);
    if (file.size > MAX_FILE_BYTES) return fail(c, 400, `${name} is over the 5 MB limit. Make it smaller and upload it again.`);
    if (file.size === 0) return fail(c, 400, `${name} is empty. Choose the file again.`); // and every empty file would be a "duplicate" of the first
    const data = new Uint8Array(await file.arrayBuffer());
    // No notification: the uploader hears of a failure in the reply.
    const { id, read } = await storeReceipt(c.env, { messageId: null, emailDate: null, sender: null, subject: name, body: null, bodyIsHtml: false }, [{ filename: name, contentType: type, data }], [], async () => {});
    const r = (await getReceipt(c.env.DB, id))!;
    if (!read && r.state !== "duplicate") {
      // The file never reached storage, so the receipt is empty: drop it and say so while the uploader still has the file.
      await deleteReceipt(c.env.DB, id);
      return fail(c, 500, `${name} could not be saved. Upload it again.`);
    }
    if (read) c.executionCtx.waitUntil(d.read(c.env, id).then(() => d.runMatcher(c.env, id)).catch((e) => console.error("after-upload run failed", e))); // the cron run retries
    return c.json({ receipt: detail(r) } satisfies UploadResponse, 201);
  });

  app.get("/api/settings", async (c) =>
    c.json({ forwardAddress: c.env.FORWARD_ADDRESS || null, connected: await d.fa.isConnected(c.env), baseUrl: c.env.FREEAGENT_BASE_URL } satisfies SettingsResponse));

  const redirectUri = (c: C) => `${new URL(c.req.url).origin}/oauth/callback`;

  // A full-page link, not fetch: the browser must follow the redirect to FreeAgent.
  app.get("/oauth/start", async (c) => {
    const state = hex(24);
    await c.env.DB.prepare("INSERT INTO settings (key, value) VALUES ('oauth_state', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(`${state}.${Date.now()}`).run();
    return c.redirect(d.fa.authoriseUrl(c.env, state, redirectUri(c)), 302);
  });

  // Errors go back to Settings as a fixed code, never free text, so a crafted link cannot put words on the page.
  app.get("/oauth/callback", async (c) => {
    const stored = await getSetting(c.env.DB, "oauth_state");
    const [state, at] = (stored ?? "").split(".");
    const given = c.req.query("state");
    const code = c.req.query("code");
    if (!state || !given || given !== state || Date.now() - Number(at) > STATE_TTL_MS) return c.redirect("/settings?oauth=invalid", 303);
    // Single use, atomically: only the callback whose delete removes this exact value goes on. A second callback racing
    // it, or an old one after a newer start replaced the state, deletes nothing and stops here.
    const taken = await c.env.DB.prepare("DELETE FROM settings WHERE key = 'oauth_state' AND value = ?").bind(stored).run();
    if (taken.meta.changes !== 1) return c.redirect("/settings?oauth=invalid", 303);
    if (!code) return c.redirect("/settings?oauth=no_code", 303);
    await d.fa.exchangeCode(c.env, code, redirectUri(c));
    return c.redirect("/settings?oauth=connected", 303);
  });

  // Loads the receipt and checks the action fits its state; a Response means stop.
  const guard = async (c: C, action: Action): Promise<Receipt | Response> => {
    const r = await getReceipt(c.env.DB, c.req.param("id")!);
    if (!r) return fail(c, 404, "No such receipt.");
    const verb: Record<Action, string> = { match: "matched", retry: "retried", merge: "merged", delete: "deleted" };
    if (!ACTIONS[r.state].includes(action)) return fail(c, 409, `${STATE_LABEL[r.state]} receipts cannot be ${verb[action]}.`);
    return r;
  };

  app.get("/api/receipts/:id", async (c) => {
    const r = await getReceipt(c.env.DB, c.req.param("id"));
    if (!r) return fail(c, 404, "No such receipt.");
    const rivals = (await Promise.all(r.rivals.map((id) => getReceipt(c.env.DB, id)))).filter((o) => o !== null);
    return c.json({ receipt: detail(r, sameLineOf(r, rivals)), files: fileInfos(r, await listFiles(c.env.DB, r.id)), events: await listEvents(c.env.DB, r.id), email: emailInfo(r) } satisfies ReceiptResponse);
  });

  app.get("/api/receipts/:id/body", async (c) => {
    const r = await getReceipt(c.env.DB, c.req.param("id"));
    if (!r?.body) return c.text("Not found", 404);
    return new Response(r.body, {
      headers: {
        "Content-Type": `${r.bodyIsHtml ? "text/html" : "text/plain"}; charset=utf-8`,
        "Content-Security-Policy": BODY_CSP,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
      },
    });
  });

  app.get("/api/receipts/:id/files/:fileId", async (c) => {
    const file = (await listFiles(c.env.DB, c.req.param("id"))).find((f) => f.id === c.req.param("fileId"));
    const obj = file && (await c.env.FILES.get(file.r2Key));
    if (!file || !obj) return c.text("Not found", 404);
    const safe = SAFE_TYPES.has(file.contentType);
    return new Response(obj.body, {
      headers: {
        "Content-Type": safe ? file.contentType : "application/octet-stream",
        "Content-Disposition": safe ? "inline" : "attachment",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
      },
    });
  });

  app.get("/api/receipts/:id/match", async (c) => {
    const r = await guard(c, "match");
    if (r instanceof Response) return r;
    const centre = Date.parse(receiptDay(r)) || Date.parse(r.receivedAt);
    const from = new Date(centre - MANUAL_MATCH_DAYS * DAY_MS).toISOString().slice(0, 10);
    const to = new Date(centre + MANUAL_MATCH_DAYS * DAY_MS).toISOString().slice(0, 10);
    const near = (await d.fa.listBankLines(c.env, from, false)) // every currency: a non-GBP payment is matched here by hand
      .filter((l) => l.datedOn >= from && l.datedOn <= to);
    const held = await usedLines(c.env.DB);
    // The lines the matcher's rules accept for this receipt go first, marked fits.
    let fits = new Set<string>();
    if (r.totalMinor !== null && r.currency) {
      const others = new Set([...held].filter((u) => u !== r.pinnedLine));
      const rate = r.currency === "GBP" ? 1 : await d.rate(c.env, receiptDay(r), r.currency);
      const dec = decide({ totalMinor: r.totalMinor, currency: r.currency, date: receiptDay(r), supplier: r.supplier, confidence: r.confidence ?? 0, inputKind: r.inputKind ?? "text" }, near, others, rate);
      fits = new Set((dec.kind === "match" ? [dec.line] : dec.kind === "choice" ? dec.lines : []).map((l) => l.url));
    }
    const lines = near
      .sort((a, b) => Number(fits.has(b.url)) - Number(fits.has(a.url)) || b.datedOn.localeCompare(a.datedOn))
      .map((l) => ({
        url: l.url, datedOn: l.datedOn, amount: money(l.amountMinor, null), description: l.description, explained: l.explanations.length > 0,
        fits: fits.has(l.url), heldByOther: held.has(l.url) && l.url !== r.pinnedLine, current: l.url === r.pinnedLine,
      }));
    const files = fileInfos(r, await listFiles(c.env.DB, r.id));
    return c.json({ receipt: row(r), receiptDay: receiptDay(r), windowDays: MANUAL_MATCH_DAYS, lines, files, email: emailInfo(r) } satisfies MatchResponse);
  });

  app.post("/api/receipts/:id/match", async (c) => {
    const r = await guard(c, "match");
    if (r instanceof Response) return r;
    const raw = ((await c.req.json().catch(() => ({}))) as { line?: unknown }).line;
    const url = typeof raw === "string" ? ownLine(c.env, raw) : null;
    if (!url || !(await d.fa.getBankLine(c.env, url))) return fail(c, 400, "That is not a bank transaction in FreeAgent.");
    if (!(await pin(c.env.DB, r.id, url, "manual"))) return fail(c, 409, "Another receipt already holds that bank line.");
    if (r.state === "failed") await releaseClaim(c.env.DB, r.id); // an unconfirmed attach keeps it held; Josh has checked FreeAgent
    await updateReceipt(c.env.DB, r.id, { state: "waiting_payment", reason: null }); // the matcher acts on a pinned receipt in this state
    await addEvent(c.env.DB, r.id, `Matched by hand to bank line ${url}`);
    await d.runMatcher(c.env, r.id);
    return c.json({ receipt: detail((await getReceipt(c.env.DB, r.id))!) });
  });

  app.post("/api/receipts/:id/retry", async (c) => {
    const r = await guard(c, "retry");
    if (r instanceof Response) return r;
    if (r.pinnedBy === "auto") await unpin(c.env.DB, r.id); // a manual pin stays
    if (r.state === "failed") await releaseClaim(c.env.DB, r.id); // an unconfirmed attach keeps it held; Josh has checked FreeAgent
    await updateReceipt(c.env.DB, r.id, { state: "reading", reason: null, supplier: null, item: null, totalMinor: null, currency: null, receiptDate: null, confidence: null, inputKind: null });
    await addEvent(c.env.DB, r.id, "Retry requested");
    await d.read(c.env, r.id);
    await d.runMatcher(c.env, r.id);
    return c.json({ receipt: detail((await getReceipt(c.env.DB, r.id))!) });
  });

  // The receipts this one can merge into; those with the same amount (likely the same purchase) first.
  app.get("/api/receipts/:id/merge", async (c) => {
    const r = await guard(c, "merge");
    if (r instanceof Response) return r;
    const same = (o: Receipt) => r.totalMinor !== null && o.totalMinor === r.totalMinor && o.currency === r.currency;
    const targets = (await listReceipts(c.env.DB))
      .filter((o) => o.id !== r.id && MERGE_STATES.includes(o.state))
      .sort((a, b) => Number(same(b)) - Number(same(a))) // stable: newest first within each group
      .map((o) => ({ ...row(o), sameAmount: same(o) }));
    return c.json({ receipt: row(r), targets } satisfies MergeResponse);
  });

  // Moves this receipt's files onto another receipt and deletes this one, so both sets of files are filed on one bank line.
  app.post("/api/receipts/:id/merge", async (c) => {
    const r = await guard(c, "merge");
    if (r instanceof Response) return r;
    const into = ((await c.req.json().catch(() => ({}))) as { into?: unknown }).into;
    const target = typeof into === "string" && into !== r.id ? await getReceipt(c.env.DB, into) : null;
    if (!target) return fail(c, 400, "Choose another receipt to merge into.");
    if (!MERGE_STATES.includes(target.state)) return fail(c, 409, `${STATE_LABEL[target.state]} receipts cannot take another receipt's files.`);
    const files = await listFiles(c.env.DB, r.id);
    if (!files.length) return fail(c, 400, "This receipt has no files to merge. Delete it instead.");
    const title = row(r).title;
    const note = `Merged in ${files.length} file(s) from ${title} (receipt ${r.id}, received ${r.receivedAt.slice(0, 10)})`;
    if (!(await mergeInto(c.env.DB, r.id, target.id, MERGE_STATES, note))) {
      return fail(c, 409, "One of these receipts is being filed now or is already in FreeAgent. Reload the page and check.");
    }
    await d.runMatcher(c.env, target.id); // the bank line may now fit only the receipt that is left
    return c.json({ receipt: detail((await getReceipt(c.env.DB, target.id))!) });
  });

  app.delete("/api/receipts/:id", async (c) => {
    const r = await guard(c, "delete");
    if (r instanceof Response) return r;
    const files = await deleteReceipt(c.env.DB, r.id);
    try {
      if (files.length) await c.env.FILES.delete(files.map((f) => f.r2Key)); // filed receipts have none left; FreeAgent is not touched
    } catch (e) {
      console.error("R2 delete failed", r.id, e);
    }
    return c.json({ ok: true });
  });

  app.all("/api/*", (c) => fail(c, 404, "No such API route."));

  // Everything else is the UI: a built file, or index.html for a client route (not_found_handling).
  app.get("*", async (c) => {
    const res = await c.env.ASSETS.fetch(c.req.raw);
    const out = new Response(res.body, res);
    if (out.headers.get("Content-Type")?.startsWith("text/html")) {
      out.headers.set("Content-Security-Policy", CSP);
      out.headers.set("Cache-Control", "no-cache"); // the hashed bundle files can cache; the page that names them cannot
    }
    return out;
  });

  return app;
}
