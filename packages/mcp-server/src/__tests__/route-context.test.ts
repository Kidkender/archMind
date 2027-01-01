import { routeContext } from "../route-context.js"
import type { IntermediateExecutionGraph } from "@kidkender/archmind-protocol"

function graph(nodes: IntermediateExecutionGraph["nodes"]): IntermediateExecutionGraph {
  // one chain, in the order given
  const edges = nodes.slice(1).map((n, i) => ({
    from: nodes[i].id, to: n.id, relation: "ir:precedes", traceability: "static" as const,
  }))
  return { entrypoint: "DELETE /vaults/{id}", method: "DELETE", path: "/vaults/{id}", nodes, edges, annotations: [] }
}

const AUTH    = { id: "mw_auth", type: "ir:auth_gate", symbol: "auth:sanctum", role: "authentication" }
const HANDLER = { id: "ctrl", type: "ir:business_handler", symbol: "VaultController::destroy", role: "handler" }
const POLICY  = { id: "policy", type: "ir:authz_check", symbol: "VaultPolicy::delete", role: "authorization" }

describe("routeContext", () => {
  test("a mutation nobody authorizes is HIGH risk, with the finding", () => {
    const { security } = routeContext(graph([AUTH, HANDLER]))
    expect(security.risk_level).toBe("HIGH")
    expect(security.findings).toEqual([
      expect.objectContaining({ type: "missing_authorization", severity: "HIGH", description: expect.stringContaining("/vaults/{id}") }),
    ])
  })

  test("an authorized mutation has no risk", () => {
    expect(routeContext(graph([AUTH, POLICY, HANDLER])).security.risk_level).toBe("NONE")
  })

  test("ignoreFindings from archmind.json applies", () => {
    const { security } = routeContext(graph([AUTH, HANDLER]), ["missing_authorization"])
    expect(security.findings).toEqual([])
    expect(security.risk_level).toBe("NONE")
  })

  test("a public mutation stays CRITICAL", () => {
    expect(routeContext(graph([HANDLER])).security.risk_level).toBe("CRITICAL")
  })
})
