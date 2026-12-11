import type { Root } from "mdast"
import { remark } from "remark"
import remarkMdx from "remark-mdx"
import { describe, expect, it } from "vitest"
import {
    compileJsSnippet,
    remarkSnippetImports,
} from "@/ingest/snippet-imports"

describe("remarkSnippetImports", () => {
    it("does not skip the sibling after an empty MDX snippet", () => {
        const mdx = [
            'import Empty from "snippets/empty.mdx"',
            'import Next from "snippets/next.mdx"',
            "",
            "<Empty />",
            "<Next />",
            "",
        ].join("\n")

        const snippetTrees = new Map<string, Root>([
            ["snippets/empty.mdx", { type: "root", children: [] }],
            [
                "snippets/next.mdx",
                {
                    type: "root",
                    children: [
                        {
                            type: "paragraph",
                            children: [
                                { type: "text", value: "Rendered next" },
                            ],
                        },
                    ],
                },
            ],
        ])

        const processor = remark()
            .use(remarkMdx)
            .use(
                remarkSnippetImports({
                    path: "guide.mdx",
                    snippetTrees,
                    jsSnippetSources: new Map(),
                    failedJsSnippets: new Map(),
                    mdxExportModules: new Map(),
                    mdxSnippetConstants: new Map(),
                    violations: [],
                    diagnostics: [],
                    moduleScopeNames: new Set(),
                    jsBindings: [],
                }),
            )

        const tree = processor.parse(mdx)
        processor.runSync(tree)
        const remainingJsx = tree.children.filter(
            (node) =>
                node.type === "mdxJsxFlowElement" ||
                node.type === "mdxJsxTextElement",
        )
        expect(remainingJsx).toEqual([])
        expect(tree.children).toEqual([
            {
                type: "paragraph",
                children: [{ type: "text", value: "Rendered next" }],
            },
        ])
    })
})

describe("compileJsSnippet", () => {
    it("rewrites aliased react/jsx-runtime imports into valid object destructuring", async () => {
        const result = await compileJsSnippet({
            path: "/snippets/shadow.jsx",
            source: [
                'const jsx = () => "shadowed"',
                "export const Shadow = () => <div>{jsx()}</div>",
            ].join("\n"),
        })

        expect("error" in result).toBe(false)
        if ("error" in result) return

        expect(result.body).not.toMatch(/\bconst\s*\{[^}]*\bas\b/)
        const factory = new Function("opts", "_c", result.body)
        const exports = factory(
            {
                jsx: (type: string, props: { children?: unknown }) => ({
                    type,
                    props,
                }),
            },
            {},
        )
        expect(exports.Shadow()).toEqual({
            type: "div",
            props: { children: "shadowed" },
        })
    })
})
