import { readFileSync, readdirSync } from "fs"
import { dirname, join } from "path"
import { fileURLToPath } from "url"

// esbuild leaves the packages listed as `external` in build.mjs out of the bundle: npm
// has to install them. One that is imported but not declared works in this workspace
// and is missing for every npm user (archmind-context in 0.8.1).
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..")

test("every external package the server imports is a dependency", () => {
  const build = readFileSync(join(root, "build.mjs"), "utf-8")
  const list = build.slice(build.indexOf("external: ["), build.indexOf("]", build.indexOf("external: [")))
  const external = new Set([...list.matchAll(/"([^"]+)"/g)].map((m) => m[1]))
  expect(external.size).toBeGreaterThan(5)

  const imported = new Set<string>()
  for (const file of readdirSync(join(root, "src")).filter((f) => f.endsWith(".ts"))) {
    const source = readFileSync(join(root, "src", file), "utf-8")
    for (const m of source.matchAll(/(?:from\s+|require\()"([^".][^"]*)"/g)) imported.add(m[1])
  }
  expect(imported).toContain("@kidkender/archmind-context")

  const { dependencies } = JSON.parse(readFileSync(join(root, "package.json"), "utf-8"))
  expect([...imported].filter((name) => external.has(name) && !(name in dependencies))).toEqual([])
})
