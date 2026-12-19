import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, get, row } from "./helpers/recordings-fixture.mjs";

const stationSn = "T8010-TEST";
const clip = (stamp, prefix = "h264_", sn = "CAM1") =>
  row(sn, stamp, { storage_path: `/media/mmcblk0p1/Camera02/${prefix}${stamp}.dat`, cipher_id: 0x4000007 });

test("T8010: read a scoped archive page, preserve codec names and use the whole station's cursor", async () => {
  const { ctx, handler, calls } = setup({ stationSn });
  const rows = [
    clip("20260101000100", "h265_"),
    { payload: clip("20260101000300") },
    clip("20260101000200", ""),
    clip("20260101000100", "h265_"),
    { ...clip("20260101000001"), frame_num: 0 },
    ...Array.from({ length: 15 }, () => clip("20251231235959", "", "CAM2")),
  ];
  ctx.eufy.readStationRecordPage = async (hub, opts) => {
    assert.equal(hub, stationSn);
    assert.equal(opts.count, 20);
    assert.equal(opts.startTime, undefined);
    assert.match(opts.endDate, /^\d{8}$/);
    return rows;
  };
  const out = await get(handler, "/recordings/CAM1");
  assert.equal(out.code, 200);
  const page = JSON.parse(out.body);
  assert.equal(page.archive, true);
  assert.equal(page.next, "20251231235959");
  assert.deepEqual(
    page.recordings.map((r) => r.name),
    ["h264_20260101000300", "20260101000200", "h265_20260101000100"],
  );
  assert.equal(page.recordings[0].start, "2026-01-01T06:03:00.000Z");
  assert.equal(page.recordings[0].cipherId, 7);
  assert.equal(calls.locked, 1);
  assert.equal(calls.table, 0);
  assert.equal((await get(handler, "/recording/CAM1/h264_20260101000300.mp4?cipher=7")).code, 200);
  assert.equal((await get(handler, "/recording/CAM1/h265_20260101000100.mp4?cipher=7")).code, 200);
  assert.deepEqual(
    calls.download.map((x) => [x.recording, x.cipherId]),
    [
      ["h264_20260101000300", 7],
      ["h265_20260101000100", 7],
    ],
  );
});

test("T8010: an SDK without archive paging keeps the original table read", async () => {
  const { handler, calls } = setup({ stationSn, rows: [clip("20260101120000", "")] });
  const result = await get(handler, "/recordings/CAM1");
  assert.equal(result.code, 200);
  assert.equal(JSON.parse(result.body).recordings[0].name, "20260101120000");
  assert.equal(calls.table, 1);
  assert.equal((await get(handler, "/recordings/CAM1?before=20260101120000")).code, 400);
  assert.equal(calls.table, 1);
});

test("T8010: older pages exclude overlap and terminate on a repeated cursor", async () => {
  const { ctx, handler } = setup({ stationSn });
  const cursor = "20260101120000";
  ctx.eufy.readStationRecordPage = async (_, opts) => {
    assert.equal(opts.startTime, cursor);
    return Array.from({ length: 20 }, () => clip(cursor));
  };
  const url = `/recordings/CAM1?before=${cursor}`;
  assert.deepEqual(JSON.parse((await get(handler, url)).body), { archive: true, recordings: [] });
  ctx.eufy.readStationRecordPage = async () => [clip(cursor), clip("20251231120000")];
  const page = JSON.parse((await get(handler, url)).body);
  assert.equal(page.next, undefined);
  assert.deepEqual(
    page.recordings.map((r) => r.name),
    ["h264_20251231120000"],
  );
});

test("T8010: refuse invalid inputs before I/O, distinguish a failed read from an empty page", async () => {
  const { ctx, handler, calls } = setup({ stationSn });
  assert.equal((await get(handler, "/recordings/CAM1?before=bad")).code, 400);
  assert.equal((await get(handler, "/recording/CAM1/h264_20260101120000.dat")).code, 400);
  assert.equal((await get(handler, "/recording/CAM1/h266_20260101120000")).code, 400);
  assert.equal(calls.locked, 0);
  assert.equal(calls.download.length, 0);
  ctx.eufy.readStationRecordPage = async () => {
    throw new Error("station refused");
  };
  assert.equal((await get(handler, "/recordings/CAM1")).code, 502);
  ctx.eufy.readStationRecordPage = async () => [];
  assert.equal((await get(handler, "/recordings/CAM1")).code, 200);
});
