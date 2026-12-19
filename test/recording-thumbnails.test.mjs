import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setup, get, row } from "./helpers/recordings-fixture.mjs";
import { createWarmup } from "../src/warmup.mjs";

const stationSn = "T8010-TEST";
const stamp = "20260101010101";
const url = `/recording-thumbnail/CAM1/h264_${stamp}.jpg`;
const jpeg = Buffer.from([255, 216, 255, 217]);
const clip = (at = stamp, channel = "02") =>
  row("CAM1", at, {
    storage_path: `/media/mmcblk0p1/Camera02/h264_${at}.dat`,
    thumb_path: `/media/mmcblk0p1/video/${at}_c${channel}.jpg`,
  });

test("T8010: read only the listed cover and share it across parallel requests and re-listing", async () => {
  const { ctx, handler, calls, devices } = setup({ stationSn, modules: [createWarmup] });
  const session = new EventEmitter();
  session.isConnected = true;
  devices.at(-1).raw = { member: { admin_user_id: "owner" } };
  ctx.eufy.getP2pSessions = () => new Map([[stationSn, session]]);
  const images = [];
  session.requestImage = (file, opts) => {
    images.push([file, opts]);
    session.emit("image", { file, data: jpeg });
  };
  ctx.eufy.readStationRecordPage = async () => [{ payload: clip() }];
  assert.equal((await get(handler, url)).code, 404);
  const page = await get(handler, "/recordings/CAM1");
  assert.equal(JSON.parse(page.body).recordings[0].thumbnail, true);
  assert.doesNotMatch(page.body, /mmcblk/);
  assert.equal(images.length, 0);
  const pair = await Promise.all([get(handler, url), get(handler, url)]);
  await get(handler, "/recordings/CAM1");
  for (const out of [...pair, await get(handler, url)]) {
    assert.equal(out.code, 200);
    assert.equal(out.headers["content-type"], "image/jpeg");
    assert.deepEqual(out.body, jpeg);
  }
  assert.deepEqual(images, [[clip().thumb_path, { accountId: "owner" }]]);
  assert.equal(session.listenerCount("image"), 0);
  assert.equal(calls.download.length, 0);
  assert.equal((await get(handler, url.replace("CAM1", "CAM2"))).code, 404);
  assert.equal((await get(handler, url + "/other")).code, 400);
});

test("T8010: never follow arbitrary, mismatched or stale paths; no video fallback", async () => {
  const { ctx, handler, calls } = setup({ stationSn });
  let reads = 0;
  ctx.readRecordingImage = async () => {
    reads++;
    return Buffer.from("not an image");
  };
  ctx.eufy.readStationRecordPage = async () => [clip()];
  await get(handler, "/recordings/CAM1");
  assert.equal((await get(handler, url)).code, 404);
  assert.equal((await get(handler, url)).code, 404);
  assert.equal(reads, 1);
  for (const bad of [undefined, "/etc/bad.jpg", clip(stamp, "03").thumb_path, clip("20260101010102").thumb_path]) {
    ctx.eufy.readStationRecordPage = async () => [{ ...clip(), thumb_path: bad }];
    const list = JSON.parse((await get(handler, "/recordings/CAM1")).body);
    assert.equal(list.recordings[0].thumbnail, undefined);
    assert.equal((await get(handler, url)).code, 404);
  }
  assert.equal(reads, 1);
  assert.equal(calls.download.length, 0);
});

test("T8010: evict old covers and recover from a failed station read", async () => {
  const { ctx, handler } = setup({ stationSn });
  ctx.eufy.readStationRecordPage = async () => [clip()];
  await get(handler, "/recordings/CAM1");
  ctx.readRecordingImage = async () => {
    throw new Error("offline");
  };
  assert.equal((await get(handler, url)).code, 502);
  ctx.eufy.readStationRecordPage = async () => Array.from({ length: 128 }, (_, i) => clip(String(20260201000000 + i)));
  await get(handler, "/recordings/CAM1");
  assert.equal((await get(handler, url)).code, 404);
  ctx.readRecordingImage = async () => jpeg;
  assert.equal((await get(handler, url.replace(stamp, "20260201000000"))).code, 200);
});
