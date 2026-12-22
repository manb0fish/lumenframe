// The release's local server: who may ask (Host), what it may hand out (inside dist and the media folders), bad requests.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript module
import { serve } from "../../server/serve.mjs";

let srv: { port: number; close: () => void }, tmp: string;
const get = (p: string, host?: string, method = "GET") => new Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }>((res, rej) => {
  const q = http.request({ host: "127.0.0.1", port: srv.port, path: p, method, headers: host ? { host } : {} }, r => {
    let body = ""; r.on("data", c => body += c); r.on("end", () => res({ status: r.statusCode!, body, headers: r.headers }));
  });
  q.on("error", rej); q.end();
});

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wp-server-"));
  for (const d of ["dist", "dist-old", "media"]) fs.mkdirSync(path.join(tmp, d));
  fs.writeFileSync(path.join(tmp, "dist", "index.html"), "player");
  fs.writeFileSync(path.join(tmp, "dist-old", "secret.txt"), "secret");
  fs.writeFileSync(path.join(tmp, "media", "clip.mkv"), "0123456789");
  fs.writeFileSync(path.join(tmp, "media", "empty.mkv"), "");
  for (const s of ["clip.en.srt", "clip.ass", "clipper.srt", "other.vtt"]) fs.writeFileSync(path.join(tmp, "media", s), "1\n00:00:01,000 --> 00:00:02,000\nx\n");
  process.env.MEDIA_DIRS = path.join(tmp, "media");
  srv = await serve({ root: path.join(tmp, "dist") });
});
afterAll(() => { srv?.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

describe("local server", () => {
  it("serves the player to this machine's own names, with nosniff", async () => {
    for (const host of [undefined, `localhost:${srv.port}`, `[::1]:${srv.port}`]) {
      const r = await get("/", host);
      expect(r.status).toBe(200); expect(r.body).toBe("player"); expect(r.headers["x-content-type-options"]).toBe("nosniff");
    }
  });
  it("hands out names with two dots in them, but no folder and no empty name", async () => {
    fs.writeFileSync(path.join(tmp, "media", "a..b.mkv"), "dots"); fs.mkdirSync(path.join(tmp, "media", "folder.mkv"));
    expect((await get("/media/a..b.mkv")).body).toBe("dots");
    expect(await Promise.all(["/media/folder.mkv", "/media/"].map(async p => (await get(p)).status))).toEqual([404, 404]);
    expect((await get("/media.json")).body).not.toContain("folder.mkv");
    fs.rmSync(path.join(tmp, "media", "a..b.mkv")); fs.rmdirSync(path.join(tmp, "media", "folder.mkv"));
  });
  it("refuses other host names (DNS rebinding)", async () => {
    for (const p of ["/", "/media.json", "/media/clip.mkv"]) expect((await get(p, `evil.example:${srv.port}`)).status).toBe(421);
  });
  it("hands out nothing beside dist, however the path is written", async () => {
    for (const p of ["/..%2fdist-old/secret.txt", "/..%5cdist-old%5csecret.txt", "/%2e%2e/dist-old/secret.txt", "/media/..%2fdist-old%2fsecret.txt"]) {
      const r = await get(p);
      expect(r.body, p).not.toContain("secret");
      expect(r.status, p).toBeGreaterThanOrEqual(400);
    }
  });
  it("answers a malformed path with 400", async () => {
    expect((await get("/%E0%A4%A")).status).toBe(400);
    expect((await get("/media/%E0%A4%A")).status).toBe(400);
  });
  it("lists and serves media, an empty file too", async () => {
    // subtitle files beside a video are listed with it (by its name and a dot), not as media of their own
    expect(JSON.parse((await get("/media.json")).body)).toEqual([{ name: "clip.mkv", size: 10, subs: ["clip.ass", "clip.en.srt"] }, { name: "empty.mkv", size: 0, subs: [] }]);
    expect((await get("/media/clip.en.srt")).body).toMatch(/-->/);
    expect((await get("/media/clip.mkv")).body).toBe("0123456789");
    const e = await get("/media/empty.mkv");
    expect(e.status).toBe(200); expect(e.body).toBe("");
  });
  it("answers several ranges in one request (subtitle packets), in the order asked, shorter at the end", async () => {
    const r = await get("/media/clip.mkv?lf-ranges=7-8,0-2,8-20");
    expect(r.status).toBe(200); expect(r.headers["x-range-lengths"]).toBe("2,3,2"); expect(r.body).toBe("7801289");
    for (const bad of ["x", "1-", "9-2", `0-${(2 << 20)}`]) expect((await get(`/media/clip.mkv?lf-ranges=${bad}`)).status).toBe(400);
    expect((await get("/media/nothing.mkv?lf-ranges=0-1")).status).toBe(404);
    expect((await get(`/media/clip.mkv?lf-ranges=0-1`, `evil.example:${srv.port}`)).status).toBe(421);
  });
});
