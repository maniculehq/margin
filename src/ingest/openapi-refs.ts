type RefDocument = { openapi?: string }

/** JSON-pointer lookup for a local "#/..." ref. */
export function resolvePointer(root: unknown, ref: string): unknown {
    let node = root
    for (const raw of ref.slice(2).split("/")) {
        const key = raw.replaceAll("~1", "/").replaceAll("~0", "~")
        if (typeof node !== "object" || node === null) return undefined
        node = Object.entries(node).find(([k]) => k === key)?.[1]
    }
    return node
}

type RefScope =
    "object" | "object-map" | "schema" | "schema-map" | "opaque" | "literal"

const literalSchemaKeys = new Set([
    "default",
    "const",
    "enum",
    "examples",
    "example",
])
const schemaMapKeys = new Set([
    "properties",
    "patternProperties",
    "$defs",
    "definitions",
    "dependentSchemas",
])
const subschemaKeys = new Set([
    "allOf",
    "anyOf",
    "oneOf",
    "not",
    "if",
    "then",
    "else",
    "items",
    "prefixItems",
    "contains",
    "additionalProperties",
    "unevaluatedProperties",
    "unevaluatedItems",
    "propertyNames",
    "contentSchema",
])

function childRefScope(scope: RefScope, key: string): RefScope {
    if (scope === "schema-map") return "schema"
    if (scope === "object-map") return "object"
    if (scope === "schema") {
        if (literalSchemaKeys.has(key)) return "literal"
        if (schemaMapKeys.has(key)) return "schema-map"
        if (subschemaKeys.has(key)) return "schema"
        return "opaque"
    }
    if (scope === "opaque" || key.startsWith("x-")) return "opaque"
    // Named Example Objects can be references, but their payloads are data.
    if (key === "example" || key === "value") return "literal"
    // Map keys are user-authored names, not OpenAPI field names.
    if (
        key === "examples" ||
        key === "links" ||
        key === "callbacks" ||
        key === "content" ||
        key === "headers" ||
        key === "responses" ||
        key === "encoding"
    )
        return "object-map"
    return key === "schema" || key === "itemSchema" ? "schema" : "object"
}

type AgentSchemaRefs = {
    counts: Map<string, number>
    visited: Set<string>
    retained: Map<string, unknown>
}

function componentSchemaName(ref: string): string | undefined {
    const name = /^#\/components\/schemas\/([^/]+)$/.exec(ref)?.[1]
    return name?.replaceAll("~1", "/").replaceAll("~0", "~")
}

function schemaReferenceSiblings(root: RefDocument, scope: RefScope): boolean {
    return scope === "schema" && /^3\.[12]\./.test(root.openapi ?? "")
}

/** Count references in the reachable graph, not in the expanded tree. */
function countSchemaRefs(
    root: RefDocument,
    node: unknown,
    refs: AgentSchemaRefs,
): void {
    const pending: Array<{ node: unknown; scope: RefScope }> = [
        { node, scope: "object" },
    ]
    while (pending.length) {
        const current = pending.pop()
        if (!current) break
        const { node, scope } = current
        if (scope === "literal") continue
        if (Array.isArray(node)) {
            for (const item of node) pending.push({ node: item, scope })
            continue
        }
        if (typeof node !== "object" || node === null) continue
        const entries = Object.entries(node)
        const ref = entries.find(
            ([key, value]) => key === "$ref" && typeof value === "string",
        )?.[1]
        if (
            scope !== "schema-map" &&
            scope !== "object-map" &&
            typeof ref === "string" &&
            ref.startsWith("#/")
        ) {
            const target = resolvePointer(root, ref)
            if (target === undefined) continue
            if (
                schemaReferenceSiblings(root, scope) &&
                componentSchemaName(ref) !== undefined
            )
                refs.counts.set(ref, (refs.counts.get(ref) ?? 0) + 1)
            const key = JSON.stringify([scope, ref])
            if (!refs.visited.has(key)) {
                refs.visited.add(key)
                pending.push({ node: target, scope })
            }
            if (!schemaReferenceSiblings(root, scope)) continue
            for (const [key, value] of entries) {
                if (key !== "$ref")
                    pending.push({
                        node: value,
                        scope: childRefScope(scope, key),
                    })
            }
            continue
        }
        for (const [key, value] of entries) {
            pending.push({ node: value, scope: childRefScope(scope, key) })
        }
    }
}

/**
 * Inline local $refs for the agent-markdown rendering (the served page
 * dereferences client-side on its own). Shared OpenAPI 3.1/3.2 component
 * schemas can stay as local references backed by emitted definitions.
 */
function inlineRefs(
    root: RefDocument,
    node: unknown,
    stack: Set<string>,
    refs: AgentSchemaRefs,
    scope: RefScope = "object",
    inDefinition = false,
): unknown {
    if (scope === "literal") return node
    if (Array.isArray(node))
        return node.map((n) =>
            inlineRefs(root, n, stack, refs, scope, inDefinition),
        )
    if (typeof node !== "object" || node === null) return node
    const entries = Object.entries(node)
    const ref = entries.find(([k, v]) => k === "$ref" && typeof v === "string")
    if (
        scope !== "schema-map" &&
        scope !== "object-map" &&
        ref &&
        typeof ref[1] === "string" &&
        ref[1].startsWith("#/")
    ) {
        const target = resolvePointer(root, ref[1])
        if (target === undefined) return node
        // Retain shared component definitions rather than duplicating them.
        // A bounded inline depth also keeps long single-use reference paths compact.
        const retain =
            schemaReferenceSiblings(root, scope) &&
            componentSchemaName(ref[1]) !== undefined &&
            (inDefinition ||
                (refs.counts.get(ref[1]) ?? 0) > 1 ||
                stack.has(ref[1]) ||
                stack.size >= 16)
        if (retain) refs.retained.set(ref[1], target)
        const resolved = retain
            ? { $ref: ref[1] }
            : stack.has(ref[1])
              ? { $ref: ref[1], circular: true }
              : inlineRefs(
                    root,
                    target,
                    new Set([...stack, ref[1]]),
                    refs,
                    scope,
                    inDefinition,
                )
        // OpenAPI 3.1 and 3.2 Schema Objects use JSON Schema: siblings of $ref still
        // apply. Keep the referenced and local constraints independent rather
        // than flattening one over the other. Other Reference Objects retain
        // their existing rendering, including OpenAPI 3.0 schema references.
        if (!schemaReferenceSiblings(root, scope) || entries.length === 1)
            return resolved
        const siblings = Object.fromEntries(
            entries
                .filter(([key]) => key !== "$ref")
                .map(([key, value]) => [
                    key,
                    inlineRefs(
                        root,
                        value,
                        stack,
                        refs,
                        childRefScope(scope, key),
                        inDefinition,
                    ),
                ]),
        )
        return {
            ...siblings,
            allOf: [
                resolved,
                ...(Array.isArray(siblings.allOf) ? siblings.allOf : []),
            ],
        }
    }
    return Object.fromEntries(
        entries.map(([k, v]) => [
            k,
            inlineRefs(
                root,
                v,
                stack,
                refs,
                childRefScope(scope, k),
                inDefinition,
            ),
        ]),
    )
}

/** Include only definitions reachable from the emitted detail, including their dependencies. */
function referencedSchemas(
    root: RefDocument,
    detail: unknown,
    refs: AgentSchemaRefs,
): Record<string, unknown> {
    const definitions = new Map<string, unknown>()
    if (!refs.retained.size) return {}
    const pending: Array<{ node: unknown; scope: RefScope }> = [
        { node: detail, scope: "object" },
    ]
    while (pending.length) {
        const current = pending.pop()
        if (!current || current.scope === "literal") continue
        const { node, scope } = current
        if (typeof node !== "object" || node === null) continue
        if (
            scope === "schema" &&
            "$ref" in node &&
            typeof node.$ref === "string"
        ) {
            const name = componentSchemaName(node.$ref)
            const target = refs.retained.get(node.$ref)
            if (
                name !== undefined &&
                target !== undefined &&
                !definitions.has(name)
            ) {
                const definition = inlineRefs(
                    root,
                    target,
                    new Set([node.$ref]),
                    refs,
                    "schema",
                    true,
                )
                definitions.set(name, definition)
                pending.push({ node: definition, scope: "schema" })
            }
        }
        for (const [key, value] of Object.entries(node))
            pending.push({
                node: value,
                scope: Array.isArray(node) ? scope : childRefScope(scope, key),
            })
    }
    return Object.fromEntries(definitions)
}

/** Reference accounting is scoped to one emitted operation and its inherited parameters. */
export function createAgentSchemaRefs(
    document: RefDocument,
    ...roots: unknown[]
) {
    const refs: AgentSchemaRefs = {
        counts: new Map(),
        visited: new Set(),
        retained: new Map(),
    }
    if (/^3\.[12]\./.test(document.openapi ?? "")) {
        for (const root of roots) countSchemaRefs(document, root, refs)
    }
    return {
        inline(node: unknown, scope: "object" | "opaque" = "object"): unknown {
            return inlineRefs(document, node, new Set(), refs, scope)
        },
        definitions(detail: unknown): Record<string, unknown> {
            return referencedSchemas(document, detail, refs)
        },
    }
}
