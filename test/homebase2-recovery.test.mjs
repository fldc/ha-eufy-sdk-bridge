import { test } from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers/recordings-fixture.mjs";

const stationSn = "T8010-TEST";
const cursor = "20260101120000";

test("T8010: coalesce identical page requests under one DB lock and pass a live stream guard", async () => {
  const { ctx, calls } = setup({ stationSn });
  const reads = [];
  ctx.eufy.readStationRecordPage = async (sn, opts) => {
    assert.equal(sn, stationSn);
    reads.push(opts);
    return [];
  };
  const list = () => ctx.listRecordings("CAM1", cursor);
  const results = await Promise.all([list(), list()]);
  assert.ok(results.every((page) => page.archive));
  assert.equal(calls.locked, 1);
  assert.equal(reads.length, 1);
  const { startTime, canReconnect, signal } = reads[0];
  assert.equal(startTime, cursor);
  assert.ok(signal instanceof AbortSignal);
  assert.ok(canReconnect());
  ctx.state.streaming.add("CAM2");
  assert.equal(canReconnect(), false);
  ctx.state.streaming.clear();
  ctx.state.activeStreams.set("CAM1", {});
  assert.equal(canReconnect(), false);
  ctx.state.activeStreams.clear();
  assert.ok(canReconnect());
  await list();
  assert.equal(calls.locked, 2);
});

test("T8010: do not guess at SDK failures or reconnect from the bridge", async () => {
  const { ctx } = setup({ stationSn });
  let closes = 0;
  let reads = 0;
  const session = { isConnected: true, close: async () => closes++ };
  ctx.eufy.getP2pSessions = () => new Map([[stationSn, session]]);
  ctx.eufy.connectStation = async () => {};
  ctx.eufy.readStationRecordPage = async () => {
    reads++;
    throw new Error(`readDatabase: ${stationSn} sent no complete history_record_info`);
  };
  assert.equal((await ctx.listRecordings("CAM1", cursor)).status, 502);
  assert.equal(reads, 1);
  assert.equal(closes, 0);
});
