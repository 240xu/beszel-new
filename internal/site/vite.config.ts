import { defineConfig } from "vite"
import path from "path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react-swc"
import { lingui } from "@lingui/vite-plugin"

export default defineConfig({
	base: "./",
	plugins: [
		react({
			plugins: [["@lingui/swc-plugin", {}]],
		}),
		lingui(),
		tailwindcss(),
	],
	esbuild: {
		legalComments: "external",
	},
	build: {
		// The public tunnel has been observed truncating a single >400 kB plain
		// JS response (the shell blanked, `net::ERR_ABORTED`). No gzip is served
		// for these assets, so the only durable fix is to keep every emitted
		// chunk comfortably below that ceiling. Split the big vendor groups
		// instead of shipping one 456 kB entry.
		rollupOptions: {
			output: {
				manualChunks(id) {
					if (!id.includes("node_modules")) return
					const n = id.replace(/\\/g, "/")
					if (n.includes("/@lingui/") || n.includes("/messageformat")) return "vendor-i18n"
					if (n.includes("/react-dom/") || n.includes("/react/") || n.includes("/scheduler/")) return "vendor-react"
					if (n.includes("/@radix-ui/")) return "vendor-radix"
					// recharts must stay in ONE chunk: splitting it by internal
					// path breaks its module init order (`isSsr` on undefined).
					if (n.includes("/recharts/")) return "vendor-recharts"
					if (n.includes("/d3-") || n.includes("/victory")) return "vendor-d3"
					if (n.includes("/@nanostores/") || n.includes("/nanostores/") || n.includes("/pocketbase/")) return "vendor-state"
					if (n.includes("/lucide-react/")) return "vendor-icons"
					if (n.includes("/shiki/") || n.includes("/@shikijs/")) return "vendor-shiki"
					if (n.includes("/@tanstack/") || n.includes("/date-fns/") || n.includes("/zod/")) return "vendor-data"
					// Split the remaining long tail by top-level package so no
					// single catch-all chunk can grow past the tunnel ceiling.
					const m = n.match(/node_modules\/(@[^/]+\/[^/]+|[^/]+)\//)
					if (m) {
						const pkg = m[1].replace(/^@/, "").replace(/\//g, "-")
						return "vendor-pkg-" + pkg
					}
					return "vendor-misc"
				},
			},
		},
	},
	resolve: {
		alias: {
			"@": path.resolve(__dirname, "./src"),
		},
	},
})
