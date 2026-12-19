import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { test } from "node:test";
import { setup, files } from "./helpers/recordings-fixture.mjs";

const supported = spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8" }).stdout?.includes("libx264");
const stationSn = "T8010-TEST";
const headers = { "X-Eufy-Progressive": "1" };
async function serve(t, options) {
  const { handler, dir, calls } = setup({ stationSn, ...options });
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${server.address().port}/recording/CAM1/h264_20260201010101.mp4?cipher=2`;
  return { url, dir, calls };
}

test("progressive playback is opt-in and falls back without a second P2P download", async (t) => {
  const { url, calls } = await serve(t, {});
  for (const opts of [{}, { headers }]) {
    const r = await fetch(url, opts);
    assert.equal(r.status, 200);
    assert.equal(await r.text(), "MP4:CAM1:h264_20260201010101");
  }
  assert.equal(calls.download.length, 2);
  assert.equal(calls.download[0].onFrame, undefined);
  assert.equal(typeof calls.download[1].onFrame, "function");
});

test("a progressive request preserves errors before the first byte", async (t) => {
  const { url } = await serve(t, {
    download: async () => {
      throw Object.assign(new Error("gone"), { reason: "no-data" });
    },
  });
  const r = await fetch(url, { headers });
  assert.equal(r.status, 404);
  assert.equal((await r.json()).reason, "no-data");
});

test("the bridge cancels a progressive transfer if the HTTP peer leaves", { timeout: 5000 }, async (t) => {
  let notify, cancelled;
  const started = new Promise((resolve) => {
    notify = resolve;
  });
  const stopped = new Promise((resolve) => {
    cancelled = resolve;
  });
  const { url } = await serve(t, {
    download: async (sn, { signal }) => {
      notify();
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      cancelled();
      throw new Error("aborted");
    },
  });
  const control = new AbortController();
  const response = fetch(url, { headers, signal: control.signal });
  await started;
  control.abort();
  await assert.rejects(response);
  await stopped;
});

test("a non-HomeBase 2 station never starts the progressive muxer", async (t) => {
  const { url, calls } = await serve(t, { stationSn: "OTHER" });
  const r = await fetch(url, { headers });
  assert.equal(r.status, 200);
  await r.arrayBuffer();
  assert.equal(calls.download[0].onFrame, undefined);
});

// Generate synthetic Annex B with access unit delimiters and ADTS, not camera data.
function encode(input, opts) {
  const cmd = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", input, "-t", "3", ...opts, "pipe:1"]);
  assert.equal(cmd.status, 0, cmd.stderr.toString());
  return cmd.stdout;
}
function feed(onFrame) {
  const video = encode("testsrc2=size=128x96:rate=15", [
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-x264-params",
    "aud=1:keyint=15",
    "-f",
    "h264",
  ]);
  const audio = encode("sine=frequency=440:sample_rate=16000", ["-c:a", "aac", "-f", "adts"]);
  const aud = Buffer.from([0, 0, 0, 1, 9]);
  let offset = 0;
  for (let i = 0; i < 45; i++) {
    const next = video.indexOf(aud, offset + aud.length);
    onFrame({
      kind: "video",
      data: video.subarray(offset, next < 0 ? undefined : next),
      timestampMs: Math.round((i * 1000) / 15),
      keyframe: i % 15 === 0,
      codec: "h264",
    });
    offset = next;
    if (i === 2) onFrame({ kind: "audio", data: audio });
  }
  return { video, audio, frames: 45, fps: 15 };
}

for (const fail of [false, true])
  test(
    `progressive MP4 delivers a fragment before download completion (transfer fails: ${fail})`,
    { skip: !supported, timeout: 12000 },
    async (t) => {
      let release;
      const wait = new Promise((resolve) => {
        release = resolve;
      });
      t.after(() => release());
      const { url, dir } = await serve(t, {
        download: async (sn, { onFrame }) => {
          const clip = feed(onFrame);
          await wait;
          if (fail) throw new Error("transfer failed");
          return clip;
        },
      });
      const r = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
      assert.equal(r.status, 200);
      assert.equal(r.headers.get("content-length"), null);
      const reader = r.body.getReader();
      let body = Buffer.alloc(0);
      // A video-only fragment can display a still while the browser waits for
      // sound until EOF. Require several samples of both tracks before release.
      function bufferedSamples(track) {
        let count = 0;
        for (let i = body.indexOf("tfhd"); i >= 0 && i + 12 <= body.length; i = body.indexOf("tfhd", i + 4)) {
          if (body.readUInt32BE(i + 8) !== track) continue;
          const run = body.indexOf("trun", i);
          if (run >= 0 && run + 12 <= body.length) count += body.readUInt32BE(run + 8);
        }
        return count;
      }
      while (!body.includes("mdat") || bufferedSamples(1) < 3 || bufferedSamples(2) < 3) {
        const { done, value } = await reader.read();
        assert.ok(!done);
        body = Buffer.concat([body, value]);
      }
      assert.ok(body.includes("moof"));
      release();
      const finish = async () => {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          body = Buffer.concat([body, value]);
        }
      };
      if (fail) await assert.rejects(finish);
      else {
        await finish();
        const decode = spawnSync(
          "ffmpeg",
          ["-xerror", "-v", "error", "-i", "pipe:0", "-map", "0:v", "-map", "0:a", "-f", "null", "-"],
          { input: body },
        );
        assert.equal(decode.status, 0, decode.stderr.toString());
      }
      assert.deepEqual(files(dir), []);
    },
  );
