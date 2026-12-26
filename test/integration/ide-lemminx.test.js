const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { resolutionContext } = require("../../spec/helpers/server-resolution");
const fs = require("node:fs");
const path = require("node:path");
const { createProject, removeProject } = require("../../spec/helpers/project");
describe("ide-lemminx discovery and managed metadata", () => {
  let fixture, server;
  beforeEach(async () => {
    fixture = createProject();
    await lumine.packages.activatePackage("ide-lemminx");
    server = require("../../lib/server");
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("ide-lemminx");
    removeProject(fixture.rootPath);
  });
  it("validates supported Java runtimes and explicit paths", async (t) => {
    t.mock.method(server, "javaMajorVersion", async () => 21);
    assert.equal(
      (await server.resolveJava(resolutionContext(), process.execPath, { PATH: "" }))?.path ?? null,
      process.execPath,
    );
    await assert.rejects(server.resolveJava(resolutionContext(), "java"), { message: /absolute/ });
    await assert.rejects(server.resolveJava(resolutionContext(), fixture.rootPath), {
      message: /executable/,
    });
    server.javaMajorVersion.mock.mockImplementation(async () => 8);
    await assert.rejects(server.resolveJava(resolutionContext(), process.execPath), {
      message: /Java 11/,
    });
  });
  it("skips an unsupported Java runtime rather than hiding a later one", async (t) => {
    const directories = ["old", "new"].map((name) => path.join(fixture.rootPath, name));
    const executable = process.platform === "win32" ? "java.exe" : "java";
    for (const directory of directories) {
      fs.mkdirSync(directory);
      fs.copyFileSync(process.execPath, path.join(directory, executable));
    }
    t.mock.method(server, "javaMajorVersion", async (command) =>
      command.startsWith(directories[0]) ? 8 : 11,
    );
    assert.equal(
      (
        await server.resolveJava(resolutionContext(), "", {
          PATH: directories.join(path.delimiter),
        })
      )?.path ?? null,
      path.join(directories[1], executable),
    );
  });
  it("prefers explicit, managed, then environment JARs and checks archive signatures", async () => {
    const jars = ["explicit", "managed", "environment"].map((name) =>
      path.join(fixture.rootPath, `${name}.jar`),
    );
    for (const jar of jars) fs.writeFileSync(jar, Buffer.from([0x50, 0x4b, 3, 4]));
    const managed = { modulePath: jars[1] },
      env = { LEMMINX_JAR: jars[2] };
    assert.equal(
      (await server.resolveJar(resolutionContext({ managedServer: managed }), jars[0], env))
        ?.path ?? null,
      jars[0],
    );
    assert.equal(
      (await server.resolveJar(resolutionContext({ managedServer: managed }), "", env))?.path ??
        null,
      jars[1],
    );
    assert.equal(
      (await server.resolveJar(resolutionContext({ managedServer: null }), "", env))?.path ?? null,
      jars[2],
    );
    fs.writeFileSync(jars[0], "not a jar");
    await assert.rejects(
      server.resolveJar(resolutionContext({ managedServer: managed }), jars[0], env),
      { message: /archive/ },
    );
  });
  it("selects stable Maven metadata and refuses previews", async (t) => {
    t.mock.method(
      server,
      "fetchText",
      async () => "<metadata><release>0.31.2</release></metadata>",
    );
    assert.equal(await server.latestServerVersion(), "0.31.2");
    assert.throws(() => server.stableVersion("0.32.0-SNAPSHOT"), { message: /stable/ });
    server.fetchText.mock.mockImplementation(async () => "<metadata/>");
    await assert.rejects(server.latestServerVersion(), { message: /stable release/ });
  });
  it("uses an explicit JAR without reading a corrupt managed installation", async () => {
    const jar = path.join(fixture.rootPath, "configured.jar");
    fs.writeFileSync(jar, Buffer.from([0x50, 0x4b, 3, 4]));
    const getManagedServer = mock.fn(() => {
      throw new Error("Corrupt managed record");
    });
    const context = resolutionContext({ ...fixture, getManagedServer });
    assert.equal((await server.resolveJar(context, jar)).path, jar);
    assert.equal(getManagedServer.mock.callCount(), 0);
    await assert.rejects(server.resolveJar(context), { message: "Corrupt managed record" });
  });
  it("downloads only the immutable complete artifact with its exact published SHA256", async (t) => {
    const url =
      "https://repo.eclipse.org/repository/lemminx-maven2-releases/org/eclipse/lemminx/org.eclipse.lemminx/0.31.2/org.eclipse.lemminx-0.31.2-uber.jar";
    const fetchTextResult = JSON.stringify({
      items: [
        {
          downloadUrl: url,
          maven2: { extension: "jar", version: "0.31.2" },
          checksum: {
            sha256: "f4fde164e785c635e5f86361dbf4b993bfe2c5f83fdb52891d058b7dfc9bcfc8",
          },
        },
      ],
    });
    t.mock.method(server, "fetchText", async () => fetchTextResult);
    const downloadFile = mock.fn(async (_url, target) =>
      fs.writeFileSync(target, Buffer.from([0x50, 0x4b, 3, 4])),
    );
    const installed = await server.installServer({
      storagePath: fixture.rootPath,
      version: "0.31.2",
      api: { downloadFile, setServerInstallationStatus() {} },
    });
    assert.deepEqual(downloadFile.mock.calls.at(-1).arguments, [
      "https://download.eclipse.org/releases/2026-09/202609091000/plugins/org.eclipse.lemminx.uber-jar_0.31.2.jar",
      path.join(fixture.rootPath, installed.module),
      {
        type: "uncompressed",
        digest: "sha256:f4fde164e785c635e5f86361dbf4b993bfe2c5f83fdb52891d058b7dfc9bcfc8",
      },
    ]);
    assert.equal(installed.module, "org.eclipse.lemminx-0.31.2-uber.jar");
    const result = JSON.stringify({ items: [] });
    server.fetchText.mock.mockImplementation(async () => result);
    await assert.rejects(
      server.installServer({
        storagePath: fixture.rootPath,
        version: "0.31.2",
        api: { downloadFile, setServerInstallationStatus() {} },
      }),
      { message: /SHA-256/ },
    );
    assert.equal(downloadFile.mock.callCount(), 1);
  });
});
describe("ide-lemminx service edges and settings", () => {
  let main, adapter, edge, cleanup;
  beforeEach(async () => {
    main = (await lumine.packages.activatePackage("ide-lemminx")).mainModule;
    cleanup = mock.fn();
    edge = main.consumeIde({
      registerAdapter(value) {
        adapter = value;
        return { dispose: cleanup };
      },
    });
  });
  afterEach(async () => {
    edge.dispose();
    for (const key of ["catalogs", "fileAssociations", "splitAttributes"])
      lumine.config.unset(`ide-lemminx.${key}`);
    await lumine.packages.deactivatePackage("ide-lemminx");
  });
  it("serves XML and XSL without advertising unsupported settings", () => {
    assert.deepEqual(adapter.grammarScopes, ["text.xml", "text.xml.xsl"]);
    const features = require("../../package.json").configSchema.features.properties;
    for (const feature of [
      "signature",
      "callHierarchy",
      "typeHierarchy",
      "codeLens",
      "inlayHints",
      "semanticTokens",
    ]) {
      assert.equal(adapter.isFeatureAvailable(feature), false);
      assert.equal(features[feature], undefined);
    }
    assert.equal(adapter.isFeatureAvailable("rename"), true);
    assert.equal(main.provideBackgroundTips().packageName, "ide-lemminx");
  });
  it("preserves upstream formatting defaults and forwards schema overrides", () => {
    assert.equal(adapter.getSettings().xml.format, undefined);
    assert.equal(adapter.getSettings().xml.validation.noGrammar, "ignore");
    lumine.config.set("ide-lemminx.catalogs", ["catalog.xml"]);
    lumine.config.set("ide-lemminx.fileAssociations", [
      { pattern: "document.xml", systemId: "schema.xsd" },
    ]);
    lumine.config.set("ide-lemminx.splitAttributes", "yes");
    assert.deepEqual(adapter.getSettings().xml.catalogs, ["catalog.xml"]);
    assert.equal(adapter.getSettings().xml.fileAssociations[0].systemId, "schema.xsd");
    assert.equal(adapter.getSettings().xml.format.splitAttributes, true);
    assert.deepEqual(adapter.getInitializationOptions().settings, adapter.getSettings());
    assert.equal(adapter.getWorkspaceConfiguration, undefined);
  });
  it("disposes only its provider edge and reacquires the current package generation", async () => {
    const secondCleanup = mock.fn();
    const second = main.consumeIde({
      registerAdapter() {
        return { dispose: secondCleanup };
      },
    });
    edge.dispose();
    assert.notEqual(cleanup.mock.callCount(), 0);
    assert.equal(secondCleanup.mock.callCount(), 0);
    second.dispose();
    const packagePath = lumine.packages.getActivePackage("ide-lemminx").path;
    await lumine.packages.deactivatePackage("ide-lemminx");
    await lumine.packages.unloadPackage("ide-lemminx");
    await lumine.packages.loadPackage(packagePath);
    const current = (await lumine.packages.activatePackage("ide-lemminx")).mainModule;
    assert.notEqual(current, main);
    assert.equal(current.provideBackgroundTips().packageName, "ide-lemminx");
  });
  it("reports missing dependencies through the client", async (t) => {
    t.mock.method(require("../../lib/server"), "resolveServer", async () => null);
    const missing = mock.fn();
    let registered;
    const registration = main.consumeIde({
      registerAdapter(value) {
        registered = value;
        return { dispose() {} };
      },
      reportMissingServer: missing,
    });
    try {
      assert.equal(await registered.resolveServer({ rootPath: "/project" }), null);
      assert.equal(missing.mock.calls.at(-1).arguments[0], "ide-lemminx");
    } finally {
      registration.dispose();
    }
  });
});
