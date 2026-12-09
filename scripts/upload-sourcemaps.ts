/**
 * After `vite build`: send the server bundle's source maps to PostHog error
 * tracking, so a reported stack resolves to the source, then delete them so
 * no deployment serves them. Needs HOG_PERSONAL_API_KEY and HOG_PROJECT_ID
 * (src/env.ts); without both it does nothing, and the build emitted no maps
 * (vite.config.ts). A configured upload that fails fails the build: errors
 * would otherwise arrive with stacks nobody can read.
 */
import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { resolve } from "node:path"

const root = resolve(import.meta.dirname, "..")

if (!process.env.HOG_PERSONAL_API_KEY || !process.env.HOG_PROJECT_ID) {
    console.log(
        "[sourcemaps] HOG_PERSONAL_API_KEY and HOG_PROJECT_ID are not both set: nothing uploaded",
    )
    process.exit(0)
}

// Nitro's output: the Vercel preset's functions, or the Node server's.
const output = [".vercel/output/functions", ".output/server"]
    .map((path) => resolve(root, path))
    .find((path) => existsSync(path))
if (!output) {
    console.error("[sourcemaps] no server build output to upload from")
    process.exit(1)
}

// The release the server's errors carry (src/instrument.ts); off Vercel hog
// names it after the checkout's commit.
const release = process.env.VERCEL_GIT_COMMIT_SHA
const upload = spawnSync(
    process.execPath,
    [
        "x",
        "hog",
        "error-tracking",
        "process",
        output,
        "--release-name",
        "margin",
        ...(release ? ["--release-version", release] : []),
        "--skip-on-conflict",
        "--delete-after",
    ],
    {
        cwd: root,
        // US Cloud unless HOG_HOST names another region.
        env: {
            ...process.env,
            HOG_HOST: process.env.HOG_HOST || "https://us.posthog.com",
        },
        stdio: "inherit",
    },
)
if (upload.status !== 0) {
    console.error(
        `[sourcemaps] hog error-tracking process failed${upload.error ? `: ${upload.error.message}` : ""}`,
    )
    process.exit(upload.status ?? 1)
}
