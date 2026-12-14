// Tests for src/lib/scheduler.ts (the Zoom Scheduler booking link).
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { DEFAULT_ZOOM_SCHEDULER_URL, zoomSchedulerUrl } from "../src/lib/scheduler.ts";

describe("zoomSchedulerUrl", () => {
  it("uses the supplied booking page by default", () => {
    assert.equal(DEFAULT_ZOOM_SCHEDULER_URL, "https://scheduler.zoom.us/sredeep");
    assert.equal(zoomSchedulerUrl(DEFAULT_ZOOM_SCHEDULER_URL), "https://scheduler.zoom.us/sredeep");
  });
  it("accepts only https zoom.us addresses, and 'off' hides it", () => {
    assert.equal(zoomSchedulerUrl("https://scheduler.zoom.us/other"), "https://scheduler.zoom.us/other");
    assert.equal(zoomSchedulerUrl("http://scheduler.zoom.us/x"), null);
    assert.equal(zoomSchedulerUrl("https://zoom.us.evil.example/x"), null);
    assert.equal(zoomSchedulerUrl("off"), null);
  });
});
