// HomeBase 2 uses a dated archive query (see below). HomeBase 3 lists recordings in its own
// `history_record_info` table, which its direct read answers with the current day's rows only;
// `downloadRecording` fetches one by name over the station's P2P session without waking the camera, and
// the bundled ffmpeg muxes it into an mp4 (see clip.mjs). Older recordings stay downloadable by name until
// the station's storage rolls over (about two weeks on a HomeBase 3).
//
//   GET /recordings/<sn>          stored recordings for a camera, newest first, as JSON
//   GET /recording/<sn>/<name>    one recording, as an mp4
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { muxMp4 } from "./clip.mjs";
import { progressiveRecording } from "./progressive-recording.mjs";

const STAMP = /^\d{14}$/;
const RECORDING_NAME = /^(?:h26[45]_)?(\d{14})$/;
const PAGE_SIZE = 20;

/** A station-local cursor, independent of the codec prefix, camera or whether the event has video. */
function rowTime(row) {
  const time = typeof row?.start_time === "string" ? row.start_time.replace(/\D/g, "") : "";
  return STAMP.test(time) ? time : undefined;
}

/**
 * A T8010 can ignore a full table read yet answer a dated page. Dates are local to the station;
 * the exclusive upper bound covers today even when the station is a day ahead of UTC. Page across
 * all cameras before filtering: the last row may belong to another camera or have no clip.
 */
async function homeBase2Page(eufy, stationSn, sn, before, rememberCover, signal, canReconnect) {
  const endDate = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10).replaceAll("-", "");
  const rows = await eufy.readStationRecordPage(stationSn, {
    startDate: "20150101",
    endDate,
    startTime: before ?? undefined,
    count: PAGE_SIZE,
    timeoutMs: 12000,
    signal,
    canReconnect,
  });
  const clips = new Map();
  let oldest;
  for (const entry of rows) {
    const row = entry?.payload ?? entry;
    const time = rowTime(row);
    if (time && (!oldest || time < oldest)) oldest = time;
    if (row?.device_sn !== sn || (before && (!time || time >= before))) continue;
    const rec = recordingOf(row);
    if (!rec) continue;
    const item = listed(rec);
    if (rememberCover(stationSn, sn, rec, row)) item.thumbnail = true;
    clips.set(rec.name, item);
  }
  const recordings = [...clips.values()].sort((a, b) => b.name.slice(-14).localeCompare(a.name.slice(-14)));
  const next = rows.length >= PAGE_SIZE && (!before || oldest < before) ? oldest : undefined;
  return { recordings, next, archive: true };
}

/**
 * A HomeBase 3 `storage_path`: `/zx/<volume>/CameraNN/<yyyyMM>/<name>/<name>.zxvideo`. The volume is
 * `emmcdata` (internal storage) or `hdd_dataN` (an installed drive); the SDK checks the path again against
 * the camera's channel and the recording name before it asks the station for it.
 */
const HB3_STORAGE_PATH = /^\/zx\/(?:emmcdata|hdd_data\d{1,2})\/Camera\d{2}\/\d{6}\/(\d{14})\/\1\.zxvideo$/;

/**
 * A HomeBase 3 path on an installed drive. Only these are handed to the SDK: on internal storage the SDK builds
 * the same `/zx/emmcdata/...` path itself, so a station without a drive is asked exactly as before.
 */
export const onDrive = (storagePath) =>
  typeof storagePath === "string" && HB3_STORAGE_PATH.test(storagePath) && !storagePath.startsWith("/zx/emmcdata/");

/** The folder a HomeBase 3 keeps one camera's recordings in (`/zx/<volume>/CameraNN`), from one of its paths. */
/** How long a station's snapshot serves downloads before its list is read again. */
export const SNAPSHOT_MS = 5 * 60_000;

const cameraDirOf = (storagePath) => storagePath.split("/").slice(0, 4).join("/");

/** A `YYYY-MM-DD HH:MM:SS` station-local time and its `±HHMM` zone as a Date, else undefined. */
export function stationTime(local, zone) {
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})$/.exec(local ?? "");
  const z = /^([+-]\d{2})(\d{2})$/.exec(zone ?? "");
  if (!m || !z) return undefined;
  const at = new Date(`${m[1]}T${m[2]}${z[1]}:${z[2]}`);
  return Number.isNaN(at.getTime()) ? undefined : at;
}

/** The station-local `yyyyMMddHHmmss` a recording is named for, in its row's zone, as a Date. */
export function stampTime(stamp, zone) {
  const s = String(stamp);
  return stationTime(
    `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)} ${s.slice(8, 10)}:${s.slice(10, 12)}:${s.slice(12, 14)}`,
    zone,
  );
}

/**
 * One `history_record_info` row as a recording, or undefined for a row that stored no video (a lock or
 * doorbell event without a clip). `name` is what `downloadRecording` takes; `cipherId` resolves a cipher
 * id above 24 bits through its low byte, as the SDK's guide derives it.
 */
export function recordingOf(row) {
  const r = row?.payload ?? row;
  const name = typeof r?.storage_path === "string" ? path.posix.parse(r.storage_path).name : "";
  const match = RECORDING_NAME.exec(name);
  if (!r?.device_sn || !match || !(r.frame_num > 0)) return undefined;
  const cipher = Number(r.cipher_id) || 0;
  return {
    deviceSn: r.device_sn,
    name,
    cipherId: cipher > 0xffffff ? cipher & 0xff : cipher,
    start: stampTime(match[1], r.time_zone) ?? stationTime(r.start_time, r.time_zone),
    end: stationTime(r.end_time, r.time_zone),
    frames: r.frame_num,
    trigger: r.trigger_type,
    storagePath: onDrive(r.storage_path) ? r.storage_path : undefined,
  };
}

/** The JSON a recording is listed as. */
const listed = (rec) => ({
  name: rec.name,
  cipherId: rec.cipherId,
  start: rec.start?.toISOString(),
  end: rec.end?.toISOString(),
  frames: rec.frames,
  trigger: rec.trigger,
});

export function createRecordings(ctx) {
  const { eufy } = ctx;
  const mux = ctx.muxClip ?? muxMp4;
  const log = (...a) => ctx.eventLog?.(...a);
  /**
   * Per station, the snapshot its latest list left: `paths` maps `${sn}/${name}` of every listed recording to
   * its drive path, or null on internal storage; `dirs` maps a camera to the drive folder its newest row
   * named, or null when that row was on internal storage (a camera with no row in the list keeps its entry);
   * `at` is when the list was read.
   */
  const snapshots = new Map();

  // Only serve covers the station listed for this camera. Never accept a path from the browser.
  // Keep the most recently listed pages in memory, including any in-flight JPEG reads.
  const covers = new Map();
  function rememberCover(stationSn, sn, rec, row) {
    const key = `${sn}/${rec.name}`;
    const prior = covers.get(key);
    covers.delete(key);
    const match = /^\/media\/mmcblk0p1\/Camera(\d{2})\/(?:h26[45]_)?(\d{14})\.dat$/.exec(row.storage_path);
    if (!match) return false;
    const file = `/media/mmcblk0p1/video/${match[2]}_c${match[1]}.jpg`;
    if (row.thumb_path !== file) return false;
    const same = prior?.stationSn === stationSn && prior.file === file;
    covers.set(key, same ? prior : { stationSn, file });
    if (covers.size > 128) covers.delete(covers.keys().next().value);
    return true;
  }

  async function recordingThumbnail(sn, name) {
    if (!RECORDING_NAME.test(name)) return undefined;
    const item = covers.get(`${sn}/${name}`);
    if (!item || item.retryAfter > Date.now()) return undefined;
    if (item.jpeg) return item.jpeg;
    item.pending ??= ctx.withDbLock(async () => {
      try {
        const jpeg = await ctx.readRecordingImage(item.stationSn, item.file);
        if (jpeg?.length <= 256 * 1024 && jpeg[0] === 0xff && jpeg[1] === 0xd8) item.jpeg = jpeg;
        return item.jpeg;
      } finally {
        if (!item.jpeg) item.retryAfter = Date.now() + 30_000;
        item.pending = undefined;
      }
    });
    return item.pending;
  }
  /** Per station, the list read in progress, shared by every caller. */
  const reads = new Map();
  /** Per station, when a download last started a list read of its own. */
  const lookups = new Map();
  /**
   * Per camera, the newest recording found on internal storage after its guessed drive path held nothing:
   * a recording no newer than it is asked on internal storage first (it predates the drive).
   */
  const internalUpTo = new Map();

  /** The station holds no recording at the path asked for: it answered so, the path was sent and refused. */
  const heldNothing = (e) => e?.reason === "no-data" && /holds no recording/.test(e?.message ?? "");

  /** The camera's SDK handle when it offers stored recordings: `{ cam, device }`, or `{ status, error }`. */
  async function cameraOf(sn) {
    let device;
    try {
      device = await eufy.getDevice(sn);
    } catch (e) {
      return { status: 404, error: String(e?.message ?? e) };
    }
    const cam = device.camera?.();
    if (typeof cam?.downloadRecording !== "function")
      return { status: 404, error: "no stored recordings on this device" };
    return { cam, device };
  }

  /** The station serial a camera's recordings are listed by. */
  async function stationOf(sn, device) {
    const own = device?.stationSn ?? device?.raw?.station_sn;
    if (own) return own;
    const listed = (await eufy.getDevices()).find((d) => (d.sn ?? d.serialNumber) === sn);
    return listed?.stationSn ?? listed?.raw?.station_sn;
  }

  /**
   * Every recording a station lists today, by camera serial, newest first. Callers asking while a read of
   * the same station is in progress share it. The lists are shared too: read them, do not change them.
   */
  function stationRecordings(stationSn) {
    let pending = reads.get(stationSn);
    if (!pending) {
      pending = readStation(stationSn).finally(() => reads.delete(stationSn));
      reads.set(stationSn, pending);
    }
    return pending;
  }

  async function readStation(stationSn) {
    const read = () => eufy.readStationTable(stationSn, "history_record_info");
    const rows = await (ctx.withDbLock ? ctx.withDbLock(read) : read());
    const byCamera = new Map();
    const paths = new Map();
    const dirs = new Map(snapshots.get(stationSn)?.dirs);
    const newest = new Map();
    let onAnyDrive = false;
    for (const row of rows) {
      const rec = recordingOf(row);
      if (!rec) continue;
      const key = `${rec.deviceSn}/${rec.name}`;
      if (!paths.has(key)) paths.set(key, rec.storagePath ?? null); // the row the list keeps, as below
      if (rec.storagePath) onAnyDrive = true;
      if (!(newest.get(rec.deviceSn) >= rec.name)) {
        newest.set(rec.deviceSn, rec.name);
        dirs.set(rec.deviceSn, rec.storagePath ? cameraDirOf(rec.storagePath) : null);
      }
      const list = byCamera.get(rec.deviceSn) ?? [];
      if (!list.some((r) => r.name === rec.name)) list.push(rec);
      byCamera.set(rec.deviceSn, list);
    }
    for (const list of byCamera.values()) list.sort((a, b) => b.name.localeCompare(a.name));
    // A list with recordings and none on a drive: the station has no drive now, for any of its cameras.
    if (newest.size && !onAnyDrive) for (const sn of dirs.keys()) dirs.set(sn, null);
    snapshots.set(stationSn, { paths, dirs, at: Date.now() });
    return byCamera;
  }

  /**
   * The snapshot a download on a HomeBase 3 goes by. Once it is SNAPSHOT_MS old, the station's list is read
   * again in the background and the old snapshot serves meanwhile, so a download does not wait on the
   * station's database lock; a drive put in or taken out and a camera moved are followed from the next
   * download on. Only a download with no snapshot yet waits for the read. After a read a download started,
   * failed or not, none is started again within SNAPSHOT_MS. Another station has no snapshot for a download
   * and is never read for one, as before drives were known here.
   */
  async function snapshotFor(stationSn) {
    if (!String(stationSn).startsWith("T8030")) return undefined;
    const snap = snapshots.get(stationSn);
    const now = Date.now();
    const last = Math.max(snap?.at ?? -Infinity, lookups.get(stationSn) ?? -Infinity);
    if (last <= now - SNAPSHOT_MS && !reads.has(stationSn)) {
      lookups.set(stationSn, now);
      stationRecordings(stationSn).catch((e) =>
        log(`reading ${stationSn}'s list for a download failed: ${e?.message ?? e}`),
      );
    }
    if (snap) return snap;
    await reads.get(stationSn)?.catch(() => {});
    return snapshots.get(stationSn);
  }

  /**
   * Where `snap` places recording `name` of camera `sn`, as `{ storagePath, guessed }`. A listed recording
   * takes the path its row named (none on internal storage); one no row in the list named (an older day) is
   * guessed in the camera's drive folder. Neither: `{}`.
   */
  function placeIn(snap, sn, name) {
    const key = `${sn}/${name}`;
    if (snap?.paths.has(key)) return { storagePath: snap.paths.get(key) ?? undefined, guessed: false };
    const dir = snap?.dirs.get(sn);
    return dir ? { storagePath: `${dir}/${name.slice(0, 6)}/${name}/${name}.zxvideo`, guessed: true } : {};
  }

  /**
   * Download recording `name` of camera `sn` from where its station's snapshot places it. A guess is tried
   * on the drive and on internal storage, the likelier first; the other only when the station answered
   * that it holds nothing at the first, so no frame of an unanswered transfer can reach the second. A guess
   * the SDK refuses for the camera's channel (the camera moved) drops the camera's folder.
   */
  async function downloadAt(cam, snap, sn, name, cipherId) {
    const { storagePath, guessed } = placeIn(snap, sn, name);
    const internal = () => cam.downloadRecording({ recording: name, cipherId });
    const atDrive = () => cam.downloadRecording({ recording: name, cipherId, storagePath });
    if (!storagePath) return internal();
    if (!guessed) return atDrive();
    if (name <= (internalUpTo.get(sn) ?? "")) {
      try {
        return await internal();
      } catch (e) {
        if (!heldNothing(e)) throw e;
        log(`/recording ${sn} ${name}: nothing on internal storage, asking ${storagePath}`);
        try {
          return await atDrive();
        } catch (refused) {
          if (refused?.reason !== "invalid-recording") throw refused;
          snap.dirs.delete(sn);
          log(`/recording ${sn} ${name}: ${refused.message}; its drive folder is dropped until the next list`);
          throw e;
        }
      }
    }
    try {
      return await atDrive();
    } catch (e) {
      if (e?.reason === "invalid-recording") {
        snap.dirs.delete(sn);
        log(`/recording ${sn} ${name}: ${e.message}; its drive folder is dropped until the next list`);
        return internal();
      }
      if (!heldNothing(e)) throw e;
      log(`/recording ${sn} ${name}: nothing at ${storagePath}, asking internal storage`);
      const clip = await internal();
      if (name > (internalUpTo.get(sn) ?? "")) internalUpTo.set(sn, name);
      return clip;
    }
  }

  const pendingPages = new Map();

  // Live feeds can use a separate SDK client. Only the bridge sees all of them.
  const canReconnect = () => !ctx.state.streaming.size && !ctx.state.activeStreams.size;

  function archivePage(stationSn, sn, before) {
    const key = `${stationSn}/${sn}/${before ?? ""}`;
    if (pendingPages.has(key)) return pendingPages.get(key);
    // HA stops waiting after 30s. Include time queued behind thumbnails and other DB reads.
    const signal = AbortSignal.timeout(28000);
    const read = () => {
      signal.throwIfAborted();
      return homeBase2Page(eufy, stationSn, sn, before, rememberCover, signal, canReconnect);
    };
    const page = (ctx.withDbLock ? ctx.withDbLock(read) : read()).finally(() => pendingPages.delete(key));
    pendingPages.set(key, page);
    return page;
  }

  /** `{ recordings }` for `sn`, or `{ status, error }`. */
  async function listRecordings(sn, before) {
    if (before != null && !STAMP.test(before)) return { status: 400, error: "invalid recording cursor" };
    const found = await cameraOf(sn);
    if (!found.cam) return found;
    const stationSn = await stationOf(sn, found.device);
    if (!stationSn) return { status: 404, error: "no station for this device" };
    try {
      if (stationSn.startsWith("T8010") && typeof eufy.readStationRecordPage === "function") {
        return await archivePage(stationSn, sn, before);
      }
      if (before != null) return { status: 400, error: "station does not support archive pages" };
      const list = (await stationRecordings(stationSn)).get(sn) ?? [];
      return { recordings: list.map(listed) };
    } catch (e) {
      log(`/recordings ${sn} failed: ${e?.message ?? e}`);
      return { status: 502, error: String(e?.message ?? e) };
    }
  }

  /** One recording as `{ mp4 }`, `{ streamed: true }`, or `{ status, error, reason? }`. */
  async function recordingMp4(sn, name, { cipherId = 0, progressive } = {}) {
    const startedAt = performance.now();
    if (!RECORDING_NAME.test(name)) return { status: 400, error: "invalid recording name" };
    const found = await cameraOf(sn);
    if (!found.cam) return found;
    let snap;
    let stationSn;
    try {
      stationSn = await stationOf(sn, found.device);
      if (stationSn) snap = await snapshotFor(stationSn);
    } catch (e) {
      log(`/recording ${sn} ${name}: finding its station failed: ${e?.message ?? e}`);
    }
    const stream =
      progressive && stationSn?.startsWith("T8010") && !name.startsWith("h265_")
        ? progressiveRecording(progressive, startedAt, log)
        : undefined;
    try {
      const clip = stream
        ? await found.cam.downloadRecording({
            recording: name,
            cipherId,
            onFrame: stream.onFrame,
            signal: stream.signal,
          })
        : await downloadAt(found.cam, snap, sn, name, cipherId);
      const downloaded = performance.now();
      if (stream && (await stream.finish())) return { streamed: true };
      if (stream?.signal.aborted) return { status: 502, error: "player disconnected" };
      if (stream) log("recording: using complete MP4 before first output");
      const file = path.join(ctx.eventImageDir, `recording-${sn}-${name}-${randomUUID()}.mp4`); // one per request
      const mp4 = await muxToBuffer(clip, file);
      log(
        `/recording ${sn} ${name}: ${clip.frames} frames, ${clip.missingFrames} missing, ${clip.durationMs} ms` +
          `${clip.codec ? `, ${clip.codec}` : ""}${clip.audio?.length ? ", with audio" : ""}`,
      );
      return {
        mp4,
        clip,
        timing: `download;dur=${Math.round(downloaded - startedAt)}, mux;dur=${Math.round(performance.now() - downloaded)}`,
      };
    } catch (e) {
      log(`/recording ${sn} ${name} failed: ${e?.message ?? e}`);
      if (e?.reason === "no-data") return { status: 404, error: String(e.message), reason: e.reason };
      return e?.reason
        ? { status: 502, error: String(e.message), reason: e.reason }
        : { status: 500, error: String(e?.message ?? e) };
    } finally {
      stream?.dispose();
    }
  }

  /** Mux `clip` through `file` and answer the mp4's bytes, leaving nothing behind. */
  async function muxToBuffer(clip, file) {
    try {
      await mux(clip, file);
      return await fs.promises.readFile(file);
    } finally {
      await fs.promises.rm(file, { force: true });
    }
  }

  return { listRecordings, recordingThumbnail, recordingMp4, stationRecordings, cameraOf, stationOf };
}
