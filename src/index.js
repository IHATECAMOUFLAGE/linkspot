import { createServer } from "node:http";
import { fileURLToPath } from "url";
import { hostname } from "node:os";
import { server as wisp, logging } from "@mercuryworkshop/wisp-js/server";
import Fastify from "fastify";
import fastifyStatic from "@fastify/static";

import { scramjetPath } from "@mercuryworkshop/scramjet/path";
import { libcurlPath } from "@mercuryworkshop/libcurl-transport";
import { baremuxPath } from "@mercuryworkshop/bare-mux/node";

const publicPath = fileURLToPath(new URL("../public/", import.meta.url));

// Wisp Configuration: Refer to the documentation at https://www.npmjs.com/package/@mercuryworkshop/wisp-js

logging.set_level(logging.NONE);
Object.assign(wisp.options, {
	allow_udp_streams: false,
	hostname_blacklist: [/example\.com/],
	dns_servers: ["1.1.1.3", "1.0.0.3"],
});

const fastify = Fastify({
	serverFactory: (handler) => {
		return createServer()
			.on("request", (req, res) => {
				res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
				res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
				handler(req, res);
			})
			.on("upgrade", (req, socket, head) => {
				if (req.url.endsWith("/wisp/")) wisp.routeRequest(req, socket, head);
				else socket.end();
			});
	},
});

fastify.register(fastifyStatic, {
	root: publicPath,
	decorateReply: true,
});

fastify.register(fastifyStatic, {
	root: scramjetPath,
	prefix: "/scram/",
	decorateReply: false,
});

fastify.register(fastifyStatic, {
	root: libcurlPath,
	prefix: "/libcurl/",
	decorateReply: false,
});

fastify.register(fastifyStatic, {
	root: baremuxPath,
	prefix: "/baremux/",
	decorateReply: false,
});

fastify.get("/api/search", async (req, reply) => {
    const query = req.query.query;
    if (!query) {
        return reply.code(400).send({ results: [] });
    }

    const q = encodeURIComponent(query + " youtube");
    const url = "https://video.search.yahoo.com/search/video?p=" + q;

    try {
        const response = await fetch(url, {
            headers: {
                "User-Agent": "Mozilla/5.0",
                "Accept": "text/html"
            }
        });

        const html = await response.text();
        const results = [];

        // Try to extract JSON from Yahoo's page
        const jsonMatch = html.match(/YUI\.Env\.SrpResults\s*=\s*(\{[\s\S]*?\});/);

        if (jsonMatch && jsonMatch[1]) {
            try {
                const data = JSON.parse(jsonMatch[1]);
                if (data.content && Array.isArray(data.content)) {
                    for (const item of data.content) {
                        const target = item.rurl || item.url || "";
                        const idMatch = target.match(/(?:v=|youtu\.be\/|\/embed\/)([a-zA-Z0-9_-]{11})/);
                        if (!idMatch) continue;

                        const id = idMatch[1];
                        const title = (item.tit || item.title || "")
                            .replace(/\\u003C\/?b\\u003E/g, "")
                            .trim();

                        results.push({
                            id,
                            title,
                            thumbnail: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
                            duration: item.l || "",
                            views: item.viewsShortFormat || "",
                            channel: item.channel || "YouTube"
                        });
                    }
                }
            } catch {}
        }

        // Fallback: scrape YouTube links manually
        if (results.length === 0) {
            const regex = /<a[^>]+href="([^"]+youtube\.com\/watch\?v=[^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
            const seen = new Set();
            let m;

            while ((m = regex.exec(html)) !== null) {
                const url = m[1];
                const idMatch = url.match(/v=([a-zA-Z0-9_-]{11})/);
                if (!idMatch) continue;

                const id = idMatch[1];
                if (seen.has(id)) continue;
                seen.add(id);

                const title = m[2].replace(/<[^>]+>/g, " ").trim();

                results.push({
                    id,
                    title,
                    thumbnail: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
                    duration: "",
                    views: "",
                    channel: "YouTube"
                });

                if (results.length >= 30) break;
            }
        }

        return reply.code(200).send({ results });

    } catch (e) {
        return reply.code(500).send({ results: [] });
    }
});

fastify.get("/api/encode", async (req, reply) => {
    const target = req.query.url;

    if (!target) {
        return reply.code(400).send("Missing url");
    }

    const html = `
        <html>
            <body style="margin:0;background:#000;display:flex;align-items:center;justify-content:center;height:100vh;">
                <video controls autoplay style="width:100%;height:auto;max-height:100vh;">
                    <source src="${target}" type="video/mp4">
                </video>
            </body>
        </html>
    `;

    reply
        .code(200)
        .type("text/html")
        .send(html);
});

fastify.get("/api/fetch", async (req, reply) => {
    try {
        const targetUrl = req.query.url;

        if (!targetUrl) {
            return reply.code(400).send({ error: "Missing ?url=" });
        }

        // Step 1: Get analytics cookie
        const analyticsRes = await fetch("https://downr.org/.netlify/functions/analytics");
        const cookie = analyticsRes.headers.get("set-cookie");

        // Step 2: Call NYT function with cookie + target URL
        const nytRes = await fetch("https://downr.org/.netlify/functions/nyt", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Cookie": cookie,
                "User-Agent": "Mozilla/5.0",
                "Accept": "application/json, text/plain, */*",
                "Accept-Language": "en-US,en;q=0.9",
                "Origin": "https://downr.org",
                "Referer": "https://downr.org/"
            },
            body: JSON.stringify({ url: targetUrl })
        });

        const body = await nytRes.text();

        reply
            .code(nytRes.status)
            .type("application/json")
            .send(body);

    } catch (err) {
        reply.code(500).send({ error: "Failed", details: err.message });
    }
});

fastify.setNotFoundHandler((res, reply) => {
	return reply.code(404).type("text/html").sendFile("404.html");
});

fastify.server.on("listening", () => {
	const address = fastify.server.address();

	// by default we are listening on 0.0.0.0 (every interface)
	// we just need to list a few
	console.log("Listening on:");
	console.log(`\thttp://localhost:${address.port}`);
	console.log(`\thttp://${hostname()}:${address.port}`);
	console.log(
		`\thttp://${
			address.family === "IPv6" ? `[${address.address}]` : address.address
		}:${address.port}`
	);
});

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

function shutdown() {
	console.log("SIGTERM signal received: closing HTTP server");
	fastify.close();
	process.exit(0);
}

let port = parseInt(process.env.PORT || "");

if (isNaN(port)) port = 8080;

fastify.listen({
	port: port,
	host: "0.0.0.0",
});