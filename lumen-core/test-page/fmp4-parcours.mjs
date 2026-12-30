// Fragmented MP4 in a real browser: opening, two seeks, another audio track, the end of the film.
// One browser per run, in the Playwright image, through the regular test page and server (see benches/README.md).
//
//   node test-page/fmp4-parcours.mjs [reference=ordinary.mp4] film.mp4[=index|no-index|refused|open] ...
//
// - index (default): seeks land where asked, the audio track changes, the last second plays to the end;
// - no-index: plays from the start, a seek and an audio change are declined by name;
// - refused: the file is declined, and the reason printed;
// - open: first frame and network only.
//
// `reference=` names an ordinary file holding the same pictures. After each seek the picture on screen is compared with the
// one that file shows at the same second: a position read back from the player would not prove which picture is displayed.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as playwright from "playwright-core";

const profile = process.env.PROFILE ?? "chromium";
const port = 8377;
const jobs = process.argv.slice(2).map((arg) => arg.split("="));
if (!jobs.length) jobs.push(["avc-sidx.mp4"]);
const server = spawn("node", ["test-page/serve.mjs"], {
  env: { ...process.env, PORT: String(port), MEDIA_ROOT: process.env.MEDIA_ROOT ?? "tests/fixtures/fmp4" },
  stdio: ["ignore", "pipe", "inherit"],
});

/** Mean difference per channel, 0 to 255, between two small captures. */
const difference = (a, b) => a.reduce((sum, value, i) => sum + Math.abs(value - b[i]), 0) / a.length;

async function openFile(browser, name) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const requests = [];
  page.on("request", (request) => {
    if (!new URL(request.url()).pathname.startsWith("/media/")) return;
    const range = /bytes=(\d+)-(\d+)/.exec(request.headers().range ?? "");
    requests.push({ at: Date.now(), bytes: range ? Number(range[2]) - Number(range[1]) + 1 : 0 });
  });
  await page.goto(`http://127.0.0.1:${port}/?auto=1&url=${encodeURIComponent("/media/" + name)}`);
  await page.waitForFunction(() => ["playing", "refused", "error"].includes(window.lumenTest?.phase), null, { timeout: 30_000, polling: 20 });
  const opened = await page.evaluate(() => {
    const { phase, events, refusal, error, playback } = window.lumenTest;
    const first = events.find((event) => event.name === "première image");
    return { phase, refusal, error, firstFrameMs: first?.ms, firstFrameAt: first ? performance.timeOrigin + first.at : Date.now(), duration: document.querySelector("video").duration, audio: playback?.currentAudioTrack };
  });
  const before = requests.filter((request) => request.at <= opened.firstFrameAt);
  return { context, page, opened, asked: { requests: before.length, kib: Math.round(before.reduce((sum, r) => sum + r.bytes, 0) / 1024), small: before.filter((r) => r.bytes > 0 && r.bytes < 65536).length } };
}

/** Seeks while paused, waits for the picture, and returns where the player says it is and what it shows. */
async function seekTo(page, target) {
  return page.evaluate(async (seconds) => {
    const video = document.querySelector("video");
    if (!video.paused) {
      video.pause();
      // In WebKit the clock runs on for a moment after a pause, and a seek asked for in the same task lands late.
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    const startedAt = performance.now();
    await window.lumenTest.seek(seconds);
    // The page's promise can settle before the element has moved: wait for the position, then for its picture.
    while (Math.abs(window.lumenTest.playback.position - seconds) > 0.13 || video.seeking || video.readyState < 2) {
      if (performance.now() - startedAt > 8_000) throw new Error(`asked ${seconds} s, still at ${window.lumenTest.playback.position}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const ms = Math.round(performance.now() - startedAt);
    await new Promise((resolve) => setTimeout(resolve, 250));
    const canvas = new OffscreenCanvas(160, 90);
    const context = canvas.getContext("2d", { willReadFrequently: true });
    context.drawImage(video, 0, 0, 160, 90);
    return { ms, at: window.lumenTest.playback.position, pixels: [...context.getImageData(0, 0, 160, 90).data] };
  }, target);
}

let browser;
let failed = 0;
try {
  assert.equal((await Promise.race([once(server.stdout, "data").then(() => "ready"), once(server, "exit").then(() => "exited")])), "ready");
  browser = await playwright[profile].launch({
    args: profile === "chromium" ? ["--autoplay-policy=no-user-gesture-required"] : [],
    firefoxUserPrefs: profile === "firefox" ? { "media.autoplay.default": 0, "media.autoplay.blocking_policy": 0 } : undefined,
  });
  let reference = null;
  for (const [first, second] of jobs) {
    const isReference = first === "reference";
    const file = isReference ? second : first;
    const kind = isReference ? "index" : (second ?? "index");
    const { context, page, opened, asked } = await openFile(browser, file);
    const line = { profile, file, kind, firstFrameMs: opened.firstFrameMs, beforeFirstFrame: asked, duration: opened.duration };
    const watchdog = setTimeout(() => void context.close(), 45_000);
    try {
      if (kind === "refused") {
        assert.equal(opened.phase, "refused", JSON.stringify(opened));
        line.refusal = opened.refusal;
        continue;
      }
      assert.equal(opened.phase, "playing", JSON.stringify(opened));
      if (kind === "open") continue;
      const origin = Number(process.env.ORIGIN ?? 0);
      if (kind === "no-index") {
        await page.waitForFunction(() => document.querySelector("video").currentTime > 1.5, null, { timeout: 15_000 });
        await page.evaluate(() => { void window.lumenTest.seek(document.querySelector("video").currentTime + 5000); });
        const other = await page.evaluate(() => window.lumenTest.playback.audioTracks.find((t) => t.number !== window.lumenTest.playback.currentAudioTrack)?.number);
        if (other) await page.selectOption("#audio", String(other));
        const warnings = await page.evaluate(() => window.lumenTest.events.filter((e) => e.name === "warning").map((e) => e.warning.key ?? e.warning.code ?? JSON.stringify(e.warning)));
        line.warnings = warnings;
        assert.ok(warnings.some((w) => w.includes("noIndexSeek")), `seek not declined: ${warnings}`);
        if (other) assert.ok(warnings.some((w) => w.includes("noIndexAudio")), `audio change not declined: ${warnings}`);
      } else {
        const targets = opened.duration - origin > 60 ? [37.52, 81.27] : [1.71, 4.09];
        const landings = [];
        // For 1.5 s after a start, a pause followed by a seek is brought back to the pause (RESUME_GUARD_MS, playbackGuard.ts),
        // on ordinary files too. That is another subject: start past it.
        await page.waitForFunction((from) => document.querySelector("video").currentTime > from + 2, origin, { timeout: 15_000 });
        for (const target of targets) landings.push({ target, ...(await seekTo(page, origin + target)) });
        line.seeks = landings.map(({ target, at, ms }) => ({ target, off: +(at - origin - target).toFixed(3), ms }));
        for (const { target, at } of landings) assert.ok(Math.abs(at - origin - target) < 0.13, `asked ${target}, at ${at}`);
        if (isReference) reference = landings;
        else if (reference) {
          line.pictures = landings.map(({ pixels }, i) => ({ same: +difference(pixels, reference[i].pixels).toFixed(2), other: +difference(pixels, reference[1 - i].pixels).toFixed(2) }));
          for (const { same, other } of line.pictures) assert.ok(same < 1 && other > 4 * same, `another picture: ${JSON.stringify(line.pictures)}`);
        }
        const other = await page.evaluate(() => window.lumenTest.playback.audioTracks.find((t) => t.number !== window.lumenTest.playback.currentAudioTrack)?.number);
        if (other) {
          await page.selectOption("#audio", String(other));
          await page.waitForFunction((track) => window.lumenTest.phase === "playing" && window.lumenTest.playback?.currentAudioTrack === track, other, { timeout: 30_000 });
          // Reopened paused: the element reads zero until its first data is in.
          await page.waitForFunction((at) => Math.abs(window.lumenTest.playback.position - at) < 0.5, origin + targets[1], { timeout: 15_000 })
            .catch(() => { throw new Error("the audio change lost the position"); });
          line.audio = { from: opened.audio, to: other, at: +(await page.evaluate(() => window.lumenTest.playback.position)).toFixed(2) };
        }
        await page.evaluate(async () => {
          const video = document.querySelector("video");
          await window.lumenTest.seek(video.duration - 1.5);
        });
      }
      await page.evaluate(() => {
        const video = document.querySelector("video");
        if (window.lumenTest.playback.diagnostics && video.currentTime < video.duration - 20) return;
        void video.play();
      });
      if (kind === "index" || process.env.TO_THE_END) {
        if (kind === "no-index") await page.evaluate(() => { document.querySelector("video").playbackRate = 4; });
        await page.waitForFunction(() => document.querySelector("video").ended, null, { timeout: 30_000 });
        line.end = await page.evaluate(() => ({ at: document.querySelector("video").currentTime, duration: document.querySelector("video").duration }));
        assert.ok(line.end.at >= line.end.duration - 0.15);
      }
      line.phase = await page.evaluate(() => window.lumenTest.phase);
      assert.equal(line.phase, "playing");
    } catch (error) {
      failed += 1;
      line.failed = String(error.message ?? error).slice(0, 600);
      line.trace = await page.evaluate(() => document.querySelector("#trace")?.textContent?.split("\n").slice(-12)).catch(() => null);
    } finally {
      clearTimeout(watchdog);
      console.log(JSON.stringify(line));
      await context.close();
    }
  }
} finally {
  await browser?.close();
  server.kill();
}
if (failed) process.exitCode = 1;
