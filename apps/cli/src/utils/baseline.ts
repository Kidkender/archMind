import { join } from "path"
import { loadTopologyBaseline } from "@kidkender/archmind-retrieval"
import type { TopologyBaseline } from "@kidkender/archmind-retrieval"

/**
 * Exit 2 when no route was parsed: there is nothing to compare, and saving it would
 * create a baseline that passes forever. parseProject already said why on stderr.
 */
export function requireRoutes(routeCount: number): void {
  if (routeCount > 0) return
  console.error("No routes analyzed — no baseline can be saved or verified.")
  process.exit(2)
}

/** Loads the baseline to verify against. Exit 2 when there is none: nothing was checked. */
export function requireBaseline(dir: string, label: string, updateCommand: string): TopologyBaseline {
  const path = join(dir, `${label}.json`)
  const stored = loadTopologyBaseline(dir, label)
  if (stored && Object.keys(stored.entries).length > 0) return stored
  console.error(stored ? `The baseline has no routes: ${path}` : `No baseline found at ${path}`)
  console.error("Nothing was verified. Create the baseline and commit it:")
  console.error(`  ${updateCommand}`)
  process.exit(2)
}

/** The command that saves the baseline being verified, with the same label and directory. */
export function updateCommand(command: string, projectRoot: string, flags: Record<string, string>): string {
  const options = ["label", "baseline-dir"].filter((f) => flags[f]).map((f) => ` --${f} ${flags[f]}`)
  return `archmind ${command} --project ${projectRoot}${options.join("")}`
}
