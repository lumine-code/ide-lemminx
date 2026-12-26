const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { LiveLspClient } = require("../../spec/helpers/live-lsp-client");
const { createProject, removeProject } = require("../../spec/helpers/project");
const { exerciseServer } = require("../../spec/helpers/exercise-server");
const serverJar = process.env.LEMMINX_JAR;
const javaPath =
  process.env.JAVA_LSP_PATH ||
  (process.env.JAVA_HOME &&
    path.join(process.env.JAVA_HOME, "bin", process.platform === "win32" ? "java.exe" : "java"));
if (process.env.REQUIRE_LEMMINX && (!serverJar || !javaPath))
  throw new Error("CI requires a real LemMinX JAR and Java runtime.");
const liveSuite = serverJar && javaPath ? describe : describe.skip;
liveSuite("ide-lemminx real LemMinX protocol and managed pipeline", () => {
  let fixture, client, adapter, edge;

  beforeEach(
    async () => {
      fixture = createProject();
      lumine.config.set("ide-lemminx.serverJar", serverJar);
      lumine.config.set("ide-lemminx.javaPath", javaPath);
      const main = (await lumine.packages.activatePackage("ide-lemminx")).mainModule;
      edge = main.consumeIde({
        registerAdapter(value) {
          adapter = value;
          client = new LiveLspClient(value, fixture.rootPath);
          return { dispose() {} };
        },
      });
    },
    { timeout: 90000 },
  );
  afterEach(
    async () => {
      await client.stop();
      edge.dispose();
      for (const key of ["serverJar", "javaPath", "fileAssociations"])
        lumine.config.unset(`ide-lemminx.${key}`);
      await lumine.packages.deactivatePackage("ide-lemminx");
      removeProject(fixture.rootPath);
    },
    { timeout: 90000 },
  );
  it(
    "returns all supported XML features from the actual Eclipse release",
    { timeout: 90000 },
    async () => {
      await client.start();
      assert.equal((await exerciseServer(client, fixture)).length, 10);
      assert.equal(
        client.registrations.some(({ method }) => method === "textDocument/rename"),
        true,
      );
    },
  );
  it(
    "installs the verified full JAR through the real managed pipeline and removes it cleanly",
    {
      timeout: 90000,
      skip:
        !process.env.CI &&
        !process.env.REQUIRE_LEMMINX &&
        process.env.LUMINE_TEST_MANAGED_INSTALL !== "1" &&
        "Set LUMINE_TEST_MANAGED_INSTALL=1 to download and install the LemMinX JAR.",
    },
    async () => {
      const packagePath = (await lumine.packages.loadPackage("ide")).path;
      const ManagedServers = require(path.join(packagePath, "lib", "managed-servers"));
      const LanguageServerManager = require(
        path.join(packagePath, "lib", "language-server-manager"),
      );
      const manager = new LanguageServerManager();
      manager.registerAdapter(adapter);
      const managed = new ManagedServers(manager, {
        storageRoot: path.join(fixture.configDirPath, "managed"),
      });
      try {
        const record = await managed.install("ide-lemminx", { version: "0.31.2" });
        assert.equal(
          record.checksum,
          "sha256:f4fde164e785c635e5f86361dbf4b993bfe2c5f83fdb52891d058b7dfc9bcfc8",
        );
        lumine.config.set("ide-lemminx.serverJar", "");
        await client.start(managed.installFor(adapter));
        assert.equal((await exerciseServer(client, fixture)).length, 10);
        await client.stop();
        await managed.uninstall("ide-lemminx");
        assert.equal(managed.installFor(adapter), null);
      } finally {
        managed.dispose();
        await manager.deactivate();
      }
    },
  );
  it(
    "uses a configured file association without editing the XML declaration",
    { timeout: 90000 },
    async () => {
      lumine.config.set("ide-lemminx.fileAssociations", [
        { pattern: "associated.xml", systemId: fixture.files.schema },
      ]);
      await client.start();
      client.open(fixture.uris.associated, "xml", fixture.texts.associated);
      const diagnostic = await client.waitFor(
        () =>
          client
            .messages("textDocument/publishDiagnostics")
            .find(
              ({ params }) => params.uri === fixture.uris.associated && params.diagnostics.length,
            ),
        "associated schema validation",
      );
      assert.equal(diagnostic.params.diagnostics[0].code, "cvc-complex-type.2.4.a");
    },
  );
});
