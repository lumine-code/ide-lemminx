const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { holdBody, verifyMetadataCancellation } = require(
  path.join(lumine.packages.resolvePackagePath("ide"), "spec", "helpers", "metadata-requests"),
);

describe("LemMinX metadata request lifetime", () => {
  let server, controller;
  const version = "0.31.2";
  const metadata = `<metadata><release>${version}</release></metadata>`;
  beforeEach(async () => {
    await lumine.packages.activatePackage("ide-lemminx");
    server = require("../../lib/server");
    controller = new AbortController();
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("ide-lemminx");
    await lumine.packages.deactivatePackage("ide");
  });

  verifyMetadataCancellation({
    packageName: "ide-lemminx",
    lookup: (signal) => server.latestServerVersion({ signal }),
    reader: "text",
    body: metadata,
  });

  it("reports transient metadata failure while selecting the verified release and preserves permanent failures", async (t) => {
    const warning = t.mock.method(console, "warn", () => {});
    const fetchResult = { ok: false, status: 503 };
    const fetch = t.mock.method(global, "fetch", async () => fetchResult);
    assert.equal(await server.latestServerVersion({ signal: controller.signal }), "0.31.2");
    assert.match(
      warning.mock.calls.at(-1).arguments[0],
      /Eclipse answered 503.*reviewed Eclipse SimRel/,
    );
    const result = { ok: false, status: 404 };
    fetch.mock.mockImplementation(async () => result);
    await assert.rejects(server.latestServerVersion({ signal: controller.signal }), {
      message: /Eclipse answered 404/,
    });
    const failure = new Error("network offline");
    fetch.mock.mockImplementation(async () => {
      throw failure;
    });
    await assert.rejects(server.latestServerVersion({ signal: controller.signal }), {
      message: "network offline",
    });
  });

  it("does not download or validate a JAR after artifact metadata cancellation", async (t) => {
    const held = holdBody("text");
    t.mock.method(global, "fetch", async () => held.response);
    const storagePath = path.join(lumine.getConfigDirPath(), "unused-jar-stage");
    const api = {
      signal: controller.signal,
      setServerInstallationStatus() {},
      downloadFile: mock.fn(async () => {}),
    };
    t.mock.method(server, "validateJar", async () => "unused.jar");
    const pending = server.installServer({ storagePath, version, api });
    await held.reading;
    controller.abort(new Error("cancelled metadata"));
    held.resolve(
      JSON.stringify({
        items: [
          {
            downloadUrl: `https://repo.eclipse.org/repository/lemminx-maven2-releases/org/eclipse/lemminx/org.eclipse.lemminx/${version}/org.eclipse.lemminx-${version}-uber.jar`,
            maven2: { extension: "jar", version },
            checksum: { sha256: "a".repeat(64) },
          },
        ],
      }),
    );
    await assert.rejects(pending, { message: "cancelled metadata" });
    assert.equal(api.downloadFile.mock.callCount(), 0);
    assert.equal(server.validateJar.mock.callCount(), 0);
  });
});
