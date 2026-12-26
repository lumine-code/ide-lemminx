const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("LemMinX metadata request lifetime", () => {
  let server, controller;
  const version = "0.31.2";
  const metadata = `<metadata><release>${version}</release></metadata>`;
  const response = (text) => ({ ok: true, text: async () => text });
  function deferred() {
    let resolve;
    const promise = new Promise((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }
  beforeEach(async () => {
    await lumine.packages.activatePackage("ide-lemminx");
    server = require("../../lib/server");
    controller = new AbortController();
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("ide-lemminx");
    await lumine.packages.deactivatePackage("ide");
  });
  it("does not fetch metadata for an already cancelled API", async (t) => {
    const fetchResult = response(metadata);
    const fetch = t.mock.method(global, "fetch", async () => fetchResult);
    controller.abort(new Error("cancelled lookup"));
    await assert.rejects(server.latestServerVersion({ signal: controller.signal }), {
      message: "cancelled lookup",
    });
    assert.equal(fetch.mock.callCount(), 0);
  });
  it("rejects a cancelled lookup even when fetch completes later", async (t) => {
    const held = deferred();
    t.mock.method(global, "fetch", () => held.promise);
    const pending = server.latestServerVersion({ signal: controller.signal });
    controller.abort(new Error("cancelled fetch"));
    held.resolve(response(metadata));
    await assert.rejects(pending, { message: "cancelled fetch" });
  });
  it("rejects cancellation while the metadata body is pending", async (t) => {
    const held = deferred();
    let reading = false;
    const fetchResult = {
      ok: true,
      text() {
        reading = true;
        return held.promise;
      },
    };
    t.mock.method(global, "fetch", async () => fetchResult);
    const pending = server.latestServerVersion({ signal: controller.signal });
    await conditionPromise(() => reading);
    controller.abort(new Error("cancelled body"));
    held.resolve(metadata);
    await assert.rejects(pending, { message: "cancelled body" });
  });
  it("preserves the 30-second deadline across response-body parsing", async (t) => {
    const timeout = new AbortController(),
      held = deferred();
    const deadline = t.mock.method(AbortSignal, "timeout", () => timeout.signal);
    let reading = false;
    const fetchResult = {
      ok: true,
      text() {
        reading = true;
        return held.promise;
      },
    };
    t.mock.method(global, "fetch", async () => fetchResult);
    const pending = server.latestServerVersion({ signal: controller.signal });
    await conditionPromise(() => reading);
    timeout.abort(new Error("metadata deadline"));
    held.resolve(metadata);
    await assert.rejects(pending, { message: "metadata deadline" });
    assert.deepEqual(
      deadline.mock.calls.map((call) => call.arguments),
      [[30000]],
    );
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
    const held = deferred();
    let reading = false;
    const fetchResult = {
      ok: true,
      text() {
        reading = true;
        return held.promise;
      },
    };
    t.mock.method(global, "fetch", async () => fetchResult);
    const storagePath = path.join(lumine.getConfigDirPath(), "unused-jar-stage");
    const api = {
      signal: controller.signal,
      setServerInstallationStatus() {},
      downloadFile: mock.fn(async () => {}),
    };
    t.mock.method(server, "validateJar", async () => "unused.jar");
    const pending = server.installServer({ storagePath, version, api });
    await conditionPromise(() => reading);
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
  for (const mode of ["caller cancellation", "adapter withdrawal"]) {
    it(`cancels the real managed-server lookup transport on ${mode}`, async (t) => {
      await lumine.packages.deactivatePackage("ide-lemminx");
      const ide = (await lumine.packages.activatePackage("ide")).mainModule;
      await lumine.packages.activatePackage("ide-lemminx");
      const managed = ide.ensureManagedServers(),
        held = deferred();
      let signal;
      t.mock.method(global, "fetch", (_url, options) => {
        signal = options.signal;
        return held.promise;
      });
      const pending = managed.latestVersion(managed.adapterFor("ide-lemminx"), {
        force: true,
        signal: controller.signal,
      });
      await conditionPromise(() => signal);
      if (mode === "caller cancellation") controller.abort();
      else await lumine.packages.deactivatePackage("ide-lemminx");
      await assert.rejects(pending);
      assert.equal(signal.aborted, true);
      held.resolve(response(metadata));
      for (let turn = 0; turn < 20; turn++) await Promise.resolve();
      assert.equal(managed.latest.has("ide-lemminx"), false);
    });
  }
});
