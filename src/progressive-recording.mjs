// Stream-copy HomeBase 2 Annex B + ADTS into fragmented MP4. Only attach to an
// opted-in archive GET. A closed or failed stream must never look like a complete MP4.
import { spawn } from "node:child_process";

// The SDK callback cannot await a slow consumer. Limit both the initial probe and
// writes queued on the two input pipes while stdout is paused by HTTP backpressure.
const MAX_PENDING = 4 * 1024 * 1024;

function args(fps) {
  // Raw H.264 has no DTS. Give the input scheduler a clock so it reads AAC
  // concurrently instead of starving it until video EOF. Never play at download
  // speed: replace both clocks with frame/sample times before writing the MP4.
  const probe = ["-probesize", "2048", "-analyzeduration", "1", "-use_wallclock_as_timestamps", "1"];
  return [
    "-nostdin",
    "-hide_banner",
    "-loglevel",
    "error",
    "-fflags",
    "+genpts",
    ...probe,
    "-fpsprobesize",
    "0",
    "-r",
    String(fps),
    "-f",
    "h264",
    "-i",
    "pipe:0",
    ...probe,
    "-f",
    "aac",
    "-i",
    "pipe:3",
    "-map",
    "0:v",
    "-map",
    "1:a",
    "-c",
    "copy",
    "-bsf:v",
    "setts=pts=N*DURATION:dts=N*DURATION",
    "-bsf:a",
    "aac_adtstoasc,setts=pts=N*DURATION:dts=N*DURATION",
    "-movflags",
    "+delay_moov+default_base_moof+frag_keyframe",
    "-frag_duration",
    "300000",
    "-max_interleave_delta",
    "300000",
    "-flush_packets",
    "1",
    "-f",
    "mp4",
    "pipe:1",
  ];
}

/** Feed the muxer as frames arrive. Until output starts we can still use the ordinary file muxer. */
export function progressiveRecording(res, startedAt, log) {
  const elapsed = () => Math.round(performance.now() - startedAt);
  const pending = [];
  const stamps = [];
  let bytes = 0;
  let audio = false;
  let proc;
  let done;
  let firstVideo;
  let firstOutput;
  let failed = false;
  const controller = new AbortController();
  function stop() {
    failed = true;
    pending.length = 0;
    proc?.stdout?.unpipe(res);
    if (proc && proc.exitCode === null && !proc.killed) proc.kill("SIGKILL");
    if (res.headersSent && !res.destroyed) res.destroy();
  }
  function disconnected() {
    controller.abort();
    stop();
  }
  res.once("close", disconnected);
  if (res.destroyed) disconnected();

  function start(fps) {
    proc = spawn("ffmpeg", args(fps), {
      stdio: ["pipe", "pipe", "ignore", "pipe"],
      timeout: 90000,
      killSignal: "SIGKILL",
    });
    done = new Promise((resolve) => {
      proc.once("error", stop);
      proc.once("close", (code) => resolve(code === 0));
    });
    for (const pipe of [proc.stdin, proc.stdout, proc.stdio[3]]) pipe.on("error", stop);
    proc.stdout.once("data", () => {
      if (failed || res.destroyed) return;
      firstOutput = elapsed();
      res.writeHead(200, {
        "content-type": "video/mp4",
        "cache-control": "private, no-store",
        "server-timing": `frame;dur=${firstVideo}, mux;dur=${firstOutput - firstVideo}`,
      });
    });
    // Do not end on stdout EOF: wait for both a successful transfer and a zero exit.
    proc.stdout.pipe(res, { end: false });
  }
  function write(frame) {
    if (failed) return;
    const pipe = frame.kind === "audio" ? proc.stdio[3] : proc.stdin;
    if (pipe.writableLength + frame.data.length > MAX_PENDING) return stop();
    pipe.write(frame.data);
  }
  function onFrame(frame) {
    if (failed) return;
    if (proc) return write(frame);
    bytes += frame.data.length;
    if (bytes > MAX_PENDING) return stop();
    pending.push(frame);
    if (frame.kind === "audio") audio = true;
    else {
      if (firstVideo === undefined) {
        firstVideo = elapsed();
        if (!frame.keyframe || frame.codec === "h265") return stop();
      }
      stamps.push(frame.timestampMs);
    }
    // Derive the input rate from camera time, not the faster-than-real-time delivery rate.
    if (!audio || stamps.length < 5) return;
    const intervals = stamps
      .slice(1, 5)
      .map((at, i) => at - stamps[i])
      .sort((a, b) => a - b);
    const fps = Math.round(2000 / (intervals[1] + intervals[2]));
    if (!(fps >= 1 && fps <= 60)) return stop();
    try {
      start(fps);
    } catch {
      return stop();
    }
    for (const item of pending) write(item);
    pending.length = 0;
  }
  async function finish() {
    const transfer = elapsed();
    if (!proc || !done) return false;
    proc.stdin.end();
    proc.stdio[3].end();
    const ok = await done;
    if (!ok || failed || firstOutput === undefined) {
      if (res.headersSent) throw new Error("recording stream interrupted");
      return false;
    }
    log(`recording timing (ms): frame=${firstVideo} output=${firstOutput} transfer=${transfer} end=${elapsed()}`);
    res.end();
    return true;
  }
  function dispose() {
    res.off("close", disconnected);
    if (!res.writableEnded) stop();
  }
  return { onFrame, signal: controller.signal, finish, dispose };
}
