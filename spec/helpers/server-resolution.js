const { createRequire } = require("node:module");
const path = require("node:path");

function requireIde(specifier) {
  const clientPath =
    typeof lumine !== "undefined" && lumine.packages
      ? lumine.packages.resolvePackagePath("ide")
      : process.env.LUMINE_TEST_IDE_PATH;
  if (!clientPath) throw new Error("Server resolution specs require LUMINE_TEST_IDE_PATH.");
  return createRequire(path.resolve(clientPath, "package.json"))(specifier);
}

function resolutionContext(context = {}) {
  const { createServerResolver } = requireIde("./lib/server-resolver");
  const { managedServer = null, ...snapshot } = context;
  return {
    rootPath: process.cwd(),
    ...snapshot,
    getManagedServer: context.getManagedServer || (() => managedServer),
    resolver: context.resolver || {
      ...createServerResolver({ environment: context.environment || process.env }),
    },
  };
}

function findOnPath(name, env = process.env) {
  return (
    resolutionContext().resolver.findExecutables(name, {
      env,
      allowShellWrapper: name === "roslyn-language-server",
    })[0] || null
  );
}

module.exports = { resolutionContext, findOnPath, requireIde };
