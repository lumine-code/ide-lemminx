const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Point } = require("lumine");
const { createProject, removeProject, position } = require("../../spec/helpers/project");
const path = require("node:path");
const serverJar = process.env.LEMMINX_JAR;
const javaPath =
  process.env.JAVA_LSP_PATH ||
  (process.env.JAVA_HOME &&
    path.join(process.env.JAVA_HOME, "bin", process.platform === "win32" ? "java.exe" : "java"));
const liveSuite = serverJar && javaPath ? describe : describe.skip;
const until = async (check, label) => {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`${label} timed out`);
};
liveSuite("ide-lemminx actual editor providers", () => {
  let fixture, editors, paths, service, published, subscription;

  beforeEach(
    async () => {
      fixture = createProject();
      editors = {};
      paths = lumine.project.getPaths();
      published = [];
      lumine.config.set("ide-lemminx.serverJar", serverJar);
      lumine.config.set("ide-lemminx.javaPath", javaPath);
      for (const name of ["language-xml", "ide", "ide-lemminx"])
        await lumine.packages.activatePackage(name);
      service = lumine.packages.getActivePackage("ide").mainModule.provideIde();
      subscription = service.onDidPublishDiagnostics((value) => published.push(value));
      lumine.project.setPaths([fixture.rootPath]);
      for (const key of [
        "main",
        "schema",
        "incomplete",
        "broken",
        "dtdBroken",
        "malformed",
        "xsl",
      ]) {
        editors[key] = await lumine.workspace.open(fixture.files[key]);
        editors[key].setGrammar(
          lumine.grammars.grammarForScopeName(key === "xsl" ? "text.xml.xsl" : "text.xml"),
        );
      }
    },
    { timeout: 90000 },
  );
  afterEach(
    async () => {
      subscription.dispose();
      for (const editor of Object.values(editors)) editor?.destroy();
      for (const editor of lumine.workspace.getTextEditors())
        if (editor.getPath()?.startsWith(fixture.rootPath)) editor.destroy();
      for (const name of ["ide-lemminx", "ide", "language-xml"])
        await lumine.packages.deactivatePackage(name);
      for (const key of [
        "serverJar",
        "javaPath",
        "features.format",
        "features.rename",
        "features.hover",
        "features.diagnostics",
        "features.codeActions",
        "features.autocomplete",
        "features.references",
        "features.symbols",
        "features.definition",
      ])
        lumine.config.unset(`ide-lemminx.${key}`);
      lumine.project.setPaths(paths);
      await lumine.fileWatchClient.settlePendingTeardown();
      removeProject(fixture.rootPath);
    },
    { timeout: 90000 },
  );
  const point = (key, fragment, inside = 1) => {
    const p = position(fixture.texts[key], fragment, inside);
    return new Point(p.line, p.character);
  };
  const main = () => lumine.packages.getActivePackage("ide").mainModule;
  const ready = async () => {
    const session = await until(
      async () =>
        (await service.activeSessionsForEditor(editors.main)).find(
          ({ adapter }) => adapter.id === "ide-lemminx",
        ),
      "XML session",
    );
    await until(
      () => session.supports("textDocument/hover", editors.main),
      "XML dynamic capabilities",
    );
    return session;
  };
  it(
    "routes schema completion, hover, references, symbols, formatting and Unicode rename",
    { timeout: 90000 },
    async () => {
      await ready();
      const m = main();
      const suggestions = await m.provideAutocomplete().getSuggestions({
        editor: editors.incomplete,
        bufferPosition: point("incomplete", "<ti", 3),
        prefix: "ti",
        activatedManually: true,
      });
      assert.equal(
        suggestions.some(({ displayText, text, snippet }) =>
          (displayText || text || snippet || "").includes("title"),
        ),
        true,
      );
      assert.ok(
        JSON.stringify(
          await m.provideContextHelp().getHelp(editors.main, point("main", "<book", 2)),
        ).includes("A documented book"),
      );
      const refs = await m
        .provideFindReferences()
        .findReferences(editors.schema, point("schema", 'name="book"', 8));
      assert.equal(
        refs.references.some(({ path }) => path === fixture.files.schema),
        true,
      );
      const definitions = await m.provideDefinitionProvider().getDefinitions(editors.schema, {
        range: { start: point("schema", 'ref="book"', 6) },
      });
      assert.equal(
        definitions.some(
          ({ path, position }) =>
            path === fixture.files.schema && Point.fromObject(position).row === 2,
        ),
        true,
      );
      const documentSymbols = m.provideDocumentSymbolProvider();
      assert.equal(
        documentSymbols
          .getDocumentSymbolSources(editors.main)
          .find(({ id }) => id === "ide:ide-lemminx").state,
        "ready",
      );
      assert.equal(
        (
          await documentSymbols.getDocumentSymbols(editors.main, {
            sourceId: "ide:ide-lemminx",
          })
        ).some(({ name }) => name === "book"),
        true,
      );
      assert.ok((await m.provideCodeFormatFile().formatEntireFile(editors.main)).length > 0);
      assert.ok(
        (
          await m.provideCodeFormatRange().formatCode(editors.main, [
            [0, 0],
            [1, 0],
          ])
        ).length > 0,
      );
      const rename = await m
        .provideRefactor()
        .rename(editors.main, point("main", "<title", 2), "heading", { dryRun: true });
      assert.equal(rename.outcome, "edits");
      const edits = rename.edits.get(fixture.files.main);
      assert.equal(edits.length, 2);
      assert.equal(
        Point.fromObject(edits[1].oldRange.start || edits[1].oldRange[0]).column,
        position(fixture.texts.main, "</title", 2).character,
      );
      assert.ok(
        service
          .adaptersForEditor(editors.xsl)
          .map(({ id }) => id)
          .includes("ide-lemminx"),
      );
    },
  );
  it(
    "applies a genuine XML quick fix and honours feature switches",
    { timeout: 90000 },
    async () => {
      const session = await ready(),
        m = main();
      await until(
        () =>
          published.some(
            ({ uri, diagnostics }) => uri === fixture.uris.malformed && diagnostics.length,
          ),
        "malformed XML diagnostics",
      );
      const actions = await m
        .provideIntentionsList()
        .getIntentions({ textEditor: editors.malformed, bufferPosition: new Point(0, 2) });
      const fix = actions.find(({ title }) => title.includes("Replace 'bok'"));
      assert.ok(fix);
      await fix.selected();
      assert.ok(editors.malformed.getText().includes("</book>"));
      lumine.config.set("ide-lemminx.features.format", false);
      assert.equal(await m.provideCodeFormatFile().formatEntireFile(editors.main), null);
      lumine.config.set("ide-lemminx.features.rename", false);
      assert.equal(
        await m.provideRefactor().rename(editors.main, point("main", "<title", 2), "heading"),
        null,
      );
      lumine.config.set("ide-lemminx.features.hover", false);
      assert.equal(
        await m.provideContextHelp().getHelp(editors.main, point("main", "<book", 2)),
        null,
      );
      assert.equal(session.supports("textDocument/hover", editors.main), false);
      assert.equal(session.supports("textDocument/codeLens", editors.main), false);
      for (const [feature, method] of [
        ["autocomplete", "textDocument/completion"],
        ["references", "textDocument/references"],
        ["symbols", "textDocument/documentSymbol"],
        ["definition", "textDocument/definition"],
        ["codeActions", "textDocument/codeAction"],
      ]) {
        lumine.config.set(`ide-lemminx.features.${feature}`, false);
        assert.equal(session.supports(method, editors.main), false);
      }
      assert.deepEqual(
        await m.provideAutocomplete().getSuggestions({
          editor: editors.incomplete,
          bufferPosition: point("incomplete", "<ti", 3),
          prefix: "ti",
          activatedManually: true,
        }),
        [],
      );
      assert.equal(
        await m
          .provideFindReferences()
          .findReferences(editors.schema, point("schema", 'name="book"', 8)),
        null,
      );
      assert.equal(
        await m.provideDocumentSymbolProvider().getDocumentSymbols(editors.main, {
          sourceId: "ide:ide-lemminx",
        }),
        null,
      );
      assert.equal(
        await m.provideDefinitionProvider().getDefinitions(editors.schema, {
          range: { start: point("schema", 'ref="book"', 6) },
        }),
        null,
      );
      assert.deepEqual(
        await m
          .provideIntentionsList()
          .getIntentions({ textEditor: editors.malformed, bufferPosition: new Point(0, 2) }),
        [],
      );
      lumine.config.set("ide-lemminx.features.diagnostics", false);
      assert.equal(service.featureEnabled(session.adapter, "diagnostics", editors.broken), false);
    },
  );
  it(
    "publishes XSD and DTD diagnostics, clears edits and restarts an unloaded generation",
    { timeout: 90000 },
    async () => {
      const previous = await ready();
      for (const key of ["broken", "dtdBroken"])
        await until(
          () =>
            published.some(
              ({ uri, diagnostics }) => uri === fixture.uris[key] && diagnostics.length,
            ),
          `${key} validation`,
        );
      const before = published.length;
      editors.broken.setText(fixture.texts.broken.replace("<wrong/>", "<title>Ada</title>"));
      await until(
        () =>
          published
            .slice(before)
            .some(
              ({ uri, diagnostics }) => uri === fixture.uris.broken && diagnostics.length === 0,
            ),
        "cleared XML diagnostics",
      );
      const pkg = lumine.packages.getActivePackage("ide-lemminx"),
        oldMain = pkg.mainModule,
        packagePath = pkg.path;
      await lumine.packages.deactivatePackage("ide-lemminx");
      await until(() => previous.state === "stopped", "XML teardown");
      assert.deepEqual(service.adaptersForEditor(editors.main), []);
      await lumine.packages.unloadPackage("ide-lemminx");
      await lumine.packages.loadPackage(packagePath);
      assert.notEqual((await lumine.packages.activatePackage("ide-lemminx")).mainModule, oldMain);
      assert.notEqual(await ready(), previous);
    },
  );
});
