// EXAMPLE: a server that makes the lighter version of a film, for the HTTP contract of docs/RELAYS.md.
//
// It is here to be read and adapted, not to be exposed as it is: it knows nothing of your users. It listens on 127.0.0.1; put it
// behind your own server, under the same origin as your page and behind your own sign-in. Node 20+ and ffmpeg, no dependency.
//
//   MEDIA_ROOT=/films node server.mjs          # then POST http://127.0.0.1:8390/lighter
//
//   PORT, HOST          8390, 127.0.0.1
//   ALLOW_ORIGIN        the one other origin whose pages may call it (`http://localhost:5173`); none by default
//   MAX_ENCODERS        2: beyond that, a request is answered 503
//   FFMPEG, FFPROBE     the programs, when they are not in the PATH. HDR films need an ffmpeg with `zscale` (libzimg)
//
// How it works. The playlist lists the whole film at once, in segments of 3 s, before anything is encoded. A segment that is asked for
// and not there moves the encoder to it. One encoder per session, stopped when the player says so, or after a minute without a request
// (a viewer who paused, a tab that was closed): the next segment asked for starts it again.
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readdir, realpath, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";

const { MEDIA_ROOT, PORT = "8390", HOST = "127.0.0.1", ALLOW_ORIGIN = "", MAX_ENCODERS = "2", FFMPEG = "ffmpeg", FFPROBE = "ffprobe" } = process.env;
if (!MEDIA_ROOT) {
  console.error("MEDIA_ROOT is missing: the folder of the films.");
  process.exit(1);
}
const ROOT = await realpath(MEDIA_ROOT);
const WORK = await mkdtemp(join(tmpdir(), "lighter-"));
const run = promisify(execFile);

const SEGMENT_S = 3;
/** Encoded ahead of the last segment asked for. Beyond that ffmpeg sleeps: nobody may ever watch it. */
const AHEAD = 20;
/** A segment a little further on is waited for; further than that, starting there is faster. */
const NEAR = 4;
const IDLE_MS = 60_000;
/** A session costs nothing once its encoder has stopped, so a long pause does not end it. */
const FORGET_MS = 12 * 3600_000;
const WAIT_MS = 25_000;
const MAX_BODY = 16_384;
const MAX_SESSIONS = 50;
const CONTAINERS = new Set([".mkv", ".mp4", ".m4v", ".mov", ".webm"]);
/** What ffmpeg may open: a playlist renamed `film.mkv` must not send it to other files or addresses. */
const INPUT = ["-protocol_whitelist", "file", "-format_whitelist", "matroska,webm,mov,mp4,m4a,3gp,3g2,mj2"];

const sessions = new Map();
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
/** An answer that is not a success. 404, 415 and 422 are final for this film; 5xx may be asked again. */
class Refusal extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// --- the film -------------------------------------------------------------------------------------

/** The file named by the page, inside MEDIA_ROOT and nowhere else, links followed. */
async function filmPath(name) {
  if (typeof name !== "string" || !name || name.includes("\0")) throw new Refusal(400, "file is missing");
  const path = await realpath(resolve(ROOT, `.${sep}${name}`)).catch(() => null);
  if (!path?.startsWith(ROOT.endsWith(sep) ? ROOT : ROOT + sep) || !(await stat(path)).isFile()) throw new Refusal(404, "no such film");
  if (!CONTAINERS.has(extname(path).toLowerCase())) throw new Refusal(415, "not a film this server reads");
  return path;
}

async function describe(path) {
  const args = ["-v", "error", ...INPUT, "-show_format", "-show_streams", "-of", "json", path];
  const { stdout } = await run(FFPROBE, args, { timeout: 20_000, maxBuffer: 8e6 }).catch(() => {
    throw new Refusal(422, "this film cannot be read");
  });
  const { streams = [], format = {} } = JSON.parse(stdout);
  const video = streams.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic);
  const duration = Number(format.duration);
  if (!video || !(duration > 0)) throw new Refusal(422, "no picture, or no duration");
  // Dolby Vision without a base layer: turned into SDR as it is, it comes out green and purple.
  if (video.side_data_list?.some((data) => data.dv_profile === 5)) throw new Refusal(422, "Dolby Vision without a base layer");
  return { path, duration, start: Number(format.start_time) || 0, video, audio: streams.filter((s) => s.codec_type === "audio") };
}

// --- the encoder ----------------------------------------------------------------------------------

/** One array element per argument, and no shell: nothing in a file name is ever interpreted. */
function encoderArgs({ film, asked }, first) {
  const at = first * SEGMENT_S;
  const { audio } = asked;
  const source = audio && film.audio[audio.index];
  const copied = source && audio.copy && source.codec_name === audio.codec;
  const soundBps = !source ? 0 : copied ? Number(source.bit_rate) || 640_000 : (audio.bps ?? Math.min(384_000, 80_000 * (source.channels || 2)));
  const videoBps = Math.max(150_000, Math.round(asked.totalBps - soundBps));
  const hdr = ["smpte2084", "arib-std-b67"].includes(film.video.color_transfer);
  return [
    ...["-v", "error", "-nostdin", ...INPUT],
    // Before `-i`: the index of the film is used. The output starts at zero; `-output_ts_offset` puts it back on the film's clock.
    ...["-ss", String(at), "-i", film.path, "-output_ts_offset", String(at + film.start), "-avoid_negative_ts", "disabled"],
    ...["-map", `0:${film.video.index}`, ...(source ? ["-map", `0:${source.index}`] : []), "-map_metadata", "-1", "-map_chapters", "-1"],
    ...["-vf", `${hdr ? "zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable,zscale=t=bt709:m=bt709:r=tv," : ""}scale='trunc(min(${asked.maxWidth},iw)/2)*2':-2,format=yuv420p`],
    // Keyframes exactly where the playlist cuts, and no picture shown out of order: each segment then starts where it says.
    ...["-c:v", "libx264", "-preset", "veryfast", "-bf", "0", "-sc_threshold", "0", "-force_key_frames", `expr:gte(t,n_forced*${SEGMENT_S})`],
    ...["-b:v", String(videoBps), "-maxrate", String(videoBps), "-bufsize", String(videoBps * 2)],
    ...(!source ? [] : copied ? ["-c:a", "copy"] : ["-c:a", "aac", "-b:a", String(soundBps), "-ac", String(audio.channels ?? Math.min(source.channels || 2, 6))]),
    // `temp_file`: a segment takes its name once complete, so a file that exists can be served.
    ...["-f", "hls", "-hls_time", String(SEGMENT_S), "-hls_list_size", "0", "-hls_segment_type", "fmp4", "-hls_flags", "temp_file"],
    // Without it, ffmpeg hides the starting point in an edit list of the header and counts each segment's own clock (`tfdt`) from zero.
    // ffprobe adds the two and shows the right time; the player reads `tfdt` alone, and the header outlives a restart of the encoder.
    ...["-hls_segment_options", "movflags=+frag_discont"],
    ...["-start_number", String(first), "-hls_fmp4_init_filename", "init.mp4", "-hls_segment_filename", "%d.m4s", "own.m3u8"],
  ];
}

const running = () => [...sessions.values()].filter((s) => s.encoder).length;

/** One change at a time per session: two segments asked for at once must not start two encoders. */
function encodeFrom(session, first) {
  return (session.turn = session.turn.catch(() => {}).then(async () => {
    if (session.closed) throw new Refusal(404, "stopped");
    if (session.encoder && first >= session.first && first <= session.made + NEAR) return;
    await stopEncoder(session);
    if (running() >= Number(MAX_ENCODERS)) throw new Refusal(503, "too many encoders");
    await rm(session.dir, { recursive: true, force: true });
    await mkdir(session.dir, { recursive: true });
    const child = spawn(FFMPEG, encoderArgs(session, first), { cwd: session.dir, stdio: ["ignore", "ignore", "pipe"] });
    Object.assign(session, { encoder: child, first, made: first - 1, asleep: false, ended: false, error: "" });
    child.stderr.on("data", (text) => (session.error = (session.error + text).slice(-2000)));
    child.once("error", (error) => (session.error = error.message));
    child.once("close", (code) => {
      if (session.encoder !== child) return;
      session.encoder = null;
      session.ended = true;
      if (code) console.error(`${session.id}: ffmpeg stopped (${code}) ${session.error}`);
    });
  }));
}

function stopEncoder(session) {
  const child = session.encoder;
  session.encoder = null;
  if (!child || child.exitCode !== null || child.signalCode !== null || !child.pid) return Promise.resolve();
  // SIGKILL: it ends a sleeping process too, and its files are thrown away anyway.
  return new Promise((done) => child.once("close", done).kill("SIGKILL"));
}

/** What is ready, what is no longer needed, and whether ffmpeg is far enough ahead. */
async function look(session) {
  const files = (await readdir(session.dir).catch(() => [])).filter((name) => name.endsWith(".m4s")).map((name) => Number.parseInt(name, 10));
  session.made = Math.max(session.first - 1, ...files);
  const kept = session.wanted - AHEAD;
  for (const old of files) if (old < kept) await rm(join(session.dir, `${old}.m4s`), { force: true });
  // What has been thrown away is no longer behind this encoder: going back there starts another.
  session.first = Math.max(session.first, kept);
  const asleep = session.made > session.wanted + AHEAD;
  if (session.encoder && asleep !== session.asleep) session.encoder.kill(asleep ? "SIGSTOP" : "SIGCONT");
  session.asleep = asleep;
}

async function close(session) {
  session.closed = true;
  sessions.delete(session.id);
  await session.turn.catch(() => {});
  await stopEncoder(session);
  await rm(session.dir, { recursive: true, force: true });
}

setInterval(() => {
  for (const session of sessions.values()) {
    const idle = Date.now() - session.seen;
    if (idle > FORGET_MS) void close(session);
    else if (idle > IDLE_MS && session.encoder) void stopEncoder(session);
    else if (session.encoder) void look(session);
  }
}, 1000).unref();

// --- HTTP -----------------------------------------------------------------------------------------

const number = (value, low, high) => {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Refusal(400, "a number is missing");
  return Math.min(high, Math.max(low, value));
};

async function readBody(req) {
  // Asked for on purpose: a page of another origin cannot send this type without the permission of `ALLOW_ORIGIN`.
  if (!/^application\/json\b/.test(req.headers["content-type"] ?? "")) throw new Refusal(400, "application/json only");
  let text = "";
  for await (const part of req) if ((text += part).length > MAX_BODY) throw new Refusal(413, "too long");
  try {
    return Object(JSON.parse(text));
  } catch {
    throw new Refusal(400, "not JSON");
  }
}

async function open(req, res) {
  const body = await readBody(req);
  const asked = { totalBps: number(body.totalBps, 200_000, 40e6), maxWidth: 2 * Math.round(number(body.maxWidth, 128, 3840) / 2), audio: null };
  const startSeconds = number(body.startSeconds, 0, 1e6);
  const film = await describe(await filmPath(body.file));
  if (body.audio) {
    const { index, codec, copy, bps, channels } = body.audio;
    if (!Number.isInteger(index) || !film.audio[index]) throw new Refusal(422, "no such audio track");
    asked.audio = { index, codec: String(codec), copy: copy === true, bps: bps == null ? null : number(bps, 32_000, 640_000), channels: channels === 2 ? 2 : null };
  }
  if (sessions.size >= MAX_SESSIONS || running() >= Number(MAX_ENCODERS)) throw new Refusal(503, "too many encoders");
  const id = randomUUID();
  const count = Math.max(1, Math.ceil((film.duration - 0.1) / SEGMENT_S));
  const wanted = Math.min(count - 1, Math.floor(startSeconds / SEGMENT_S));
  const session = { id, dir: join(WORK, id), film, asked, count, wanted, seen: Date.now(), turn: Promise.resolve(), encoder: null, first: 0, made: -1 };
  sessions.set(id, session);
  // Started before it is asked for: the first segment is what the viewer waits for.
  await encodeFrom(session, wanted).catch(async (error) => {
    await close(session);
    throw error;
  });
  send(res, 201, { playlist: `/lighter/${id}/film.m3u8`, stop: `/lighter/${id}` });
}

function playlist({ film, count }) {
  const lines = ["#EXTM3U", "#EXT-X-VERSION:7", `#EXT-X-TARGETDURATION:${SEGMENT_S}`, "#EXT-X-PLAYLIST-TYPE:VOD", "#EXT-X-MEDIA-SEQUENCE:0", '#EXT-X-MAP:URI="init.mp4"'];
  for (let i = 0; i < count; i++) lines.push(`#EXTINF:${Math.min(SEGMENT_S, film.duration - i * SEGMENT_S).toFixed(3)},`, `${i}.m4s`);
  return [...lines, "#EXT-X-ENDLIST", ""].join("\n");
}

/** Answers when the file is there. The player counts the wait as the encoder's, not the link's, as long as no header has been sent. */
async function ready(session, name, req) {
  const path = join(session.dir, name);
  const index = name === "init.mp4" ? session.wanted : Number.parseInt(name, 10);
  if (index >= session.count) throw new Refusal(404, "after the end");
  session.wanted = index;
  const until = Date.now() + WAIT_MS;
  let moved = false;
  while (Date.now() < until && !req.socket.destroyed) {
    session.seen = Date.now();
    await session.turn.catch(() => {});
    const { ended } = session;
    await look(session);
    const nothing = session.made < session.first;
    const file = await stat(path).catch(() => null);
    // The header has no temporary name: complete once a segment follows it.
    if (file?.size && !(name === "init.mp4" && nothing)) return { path, size: file.size };
    if (ended && nothing) throw new Refusal(500, "ffmpeg failed");
    // The picture may end a little before the file does: that segment will never exist.
    if (ended && index > session.made && index === session.count - 1) throw new Refusal(404, "after the last picture");
    // Each request moves the encoder once. Two that are far apart, one of them left over from a seek, would take it from each other
    // for ever: the one that came first steps aside, and the player asks again if it still needs it.
    if (!moved) await encodeFrom(session, index);
    else if (index < session.first || index > Math.max(session.made, session.first) + NEAR) throw new Refusal(503, "the encoder has moved");
    moved = true;
    await pause(60);
  }
  throw new Refusal(503, "not ready");
}

function send(res, status, body, type = "application/json") {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", ...(status === 503 ? { "Retry-After": "5" } : {}) });
  res.end(type === "application/json" ? JSON.stringify(body) : body);
}

async function answer(req, res) {
  if (ALLOW_ORIGIN) {
    res.setHeader("Access-Control-Allow-Origin", ALLOW_ORIGIN);
    res.setHeader("Vary", "Origin");
    if (req.method === "OPTIONS") {
      res.writeHead(204, { "Access-Control-Allow-Methods": "GET, POST, DELETE", "Access-Control-Allow-Headers": "authorization, content-type", "Access-Control-Max-Age": "600" });
      return res.end();
    }
  }
  const { pathname } = new URL(req.url, "http://localhost");
  if (pathname === "/lighter" && req.method === "POST") return open(req, res);
  const [, id, name] = /^\/lighter\/([0-9a-f-]{36})(?:\/(film\.m3u8|init\.mp4|\d{1,6}\.m4s))?$/.exec(pathname) ?? [];
  const session = sessions.get(id);
  if (!session) throw new Refusal(404, "unknown");
  if (!name && req.method === "DELETE") {
    await close(session);
    res.writeHead(204);
    return res.end();
  }
  if (!name || req.method !== "GET") throw new Refusal(405, "not here");
  session.seen = Date.now();
  if (name === "film.m3u8") return send(res, 200, playlist(session), "application/vnd.apple.mpegurl");
  const { path, size } = await ready(session, name, req);
  res.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": size, "Cache-Control": "no-store" });
  createReadStream(path).on("error", () => res.destroy()).pipe(res);
}

const server = createServer((req, res) => {
  answer(req, res).catch((error) => {
    if (res.headersSent) return res.destroy();
    if (!(error instanceof Refusal)) console.error(error);
    send(res, error instanceof Refusal ? error.status : 500, { error: error instanceof Refusal ? error.message : "failed" });
  });
}).listen(Number(PORT), HOST, () => console.log(`lighter versions of ${ROOT} on http://${HOST}:${PORT}/lighter`));

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, async () => {
    server.close();
    server.closeAllConnections();
    await Promise.all([...sessions.values()].map(close));
    await rm(WORK, { recursive: true, force: true });
    process.exit(0);
  });
}
