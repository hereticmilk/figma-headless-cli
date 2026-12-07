import "./isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePs, treeRssKiB } from "../src/metrics.ts";

const PS = `
    1     0   1000 /sbin/launchd
  100     1  20480 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/p/profile --headless
  101   100  10240 /Applications/Google Chrome.app/Contents/Frameworks/Helper --type=renderer
  102   100   5120 /Applications/Google Chrome.app/Contents/Frameworks/Helper --type=gpu-process --user-data-dir=/p/profile
  103   101   1024 grandchild
  200     1  99999 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/other
`;

test("parsePs reads pid, ppid, rss, command", () => {
  const rows = parsePs(PS);
  assert.equal(rows.length, 6);
  assert.deepEqual(rows[1], {
    pid: 100,
    ppid: 1,
    rssKiB: 20480,
    command: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/p/profile --headless",
  });
});

test("treeRssKiB sums the profile root and all descendants once", () => {
  assert.equal(treeRssKiB(parsePs(PS), "--user-data-dir=/p/profile"), 20480 + 10240 + 5120 + 1024);
  assert.equal(treeRssKiB(parsePs(PS), "--user-data-dir=/none"), 0);
});
