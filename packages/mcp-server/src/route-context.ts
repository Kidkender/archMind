import { buildSemanticContext } from "@kidkender/archmind-context"
import type { SemanticContext } from "@kidkender/archmind-context"
import { explain } from "@kidkender/archmind-explainer"
import type { IntermediateExecutionGraph } from "@kidkender/archmind-protocol"

/**
 * Semantic context of a route with its findings, which is where `risk_level` comes
 * from: without them an authenticated mutation nobody authorizes reads as "NONE".
 * INFO findings describe the graph ("authorization is delegated to middleware") and
 * are not a risk, so they are left out.
 */
export function routeContext(graph: IntermediateExecutionGraph, ignore?: string[]): SemanticContext {
  const findings = explain(graph, undefined, { ignore })
    .filter((f) => f.severity !== "INFO")
    .map((f) => ({ type: f.type, severity: f.severity, description: f.summary }))
  return buildSemanticContext(graph, findings)
}
