// dump-descriptors.js (claude-ext-common)
// Page snippet: run in a logged-in claude.ai tab (merged experience) to pull the bard API schemas
// out of the JS bundle. Returns a JSON string {"<file>.proto": <entry>, ...}, sorted, for
// build-descriptors.mjs to turn into descriptors.json.
//
// The bundle has carried them in two shapes:
// - until 2026-11: protobuf-es's base64 FileDescriptorProto string literals. Entry { base64 }.
// - since 2026-12: a call per file, decoder('<FileDescriptorProto JSON>', '<compact body>', [deps]),
//   the JSON holding the name, package, syntax and services (sometimes whole messages), the body
//   the rest in a compact text form (see build-descriptors.mjs). Entry { json, body }.
// Both are collected; a file found in both keeps the readable form.
//
// The files are spread over lazily loaded chunks, so this doesn't stop at the chunks the page has
// loaded: it follows their static and dynamic imports (relative "./x.js" specifiers) through the
// whole asset graph. Open a conversation first anyway: it seeds the crawl from more places.
//
//   chrome-devtools MCP: evaluate_script with this file's contents as `function`, plus `filePath`
//                        pointing at scripts/bard/descriptors-embedded.json
//   DevTools console:    copy(await (<paste>)()) and save the clipboard as descriptors-embedded.json
async () => {
	const MAX_CHUNKS = 8000;
	const seen = new Set(performance.getEntriesByType('resource').map(e => e.name)
		.filter(u => /assets-proxy.*\.js$/.test(u)));
	for (const s of document.querySelectorAll('script[src], link[rel=modulepreload][href]')) {
		const u = s.src || s.href;
		if (/assets-proxy.*\.js$/.test(u)) seen.add(u);
	}
	let queue = [...seen];
	const out = {};
	let fetched = 0;

	// A JS string literal's body (without its quotes) as the string it denotes.
	const unescapeJs = (s) => s.replace(/\\(u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|\r\n|[\s\S])/g,
		(m, all, cp, u4, x2) => {
			if (cp) return String.fromCodePoint(parseInt(cp, 16));
			if (u4 || x2) return String.fromCharCode(parseInt(u4 || x2, 16));
			const c = all[0];
			return c === 'n' ? '\n' : c === 'r' ? '\r' : c === 't' ? '\t' : c === 'b' ? '\b' : c === 'f' ? '\f'
				: c === 'v' ? '\v' : c === '0' ? '\0' : c === '\n' || all === '\r\n' ? '' : all;
		});

	// decoder('{...json...}', <body literal>: the header is always single-quoted JSON (it is full of
	// double quotes); the body takes whichever quote it doesn't contain.
	const READABLE = /'(\{"(?:[^'\\]|\\[\s\S])*?\})'\s*,\s*(?:'((?:[^'\\]|\\[\s\S])*)'|"((?:[^"\\]|\\[\s\S])*)"|`((?:[^`\\$]|\\[\s\S])*)`)/g;
	const BASE64 = /["'`]([A-Za-z0-9+/]{100,}={0,2})["'`]/g;
	const IMPORTS = /["'](\.{1,2}\/[\w./-]+?\.js)["']/g;

	const scan = (text) => {
		for (const m of text.matchAll(READABLE)) {
			let header;
			try {
				header = JSON.parse(unescapeJs(m[1]));
			} catch (e) {
				continue;
			}
			if (typeof header?.name !== 'string' || !header.name.endsWith('.proto')) continue;
			out[header.name] = { json: JSON.stringify(header), body: unescapeJs(m[2] ?? m[3] ?? m[4] ?? '') };
		}
		for (const m of text.matchAll(BASE64)) {
			let bin;
			try {
				bin = atob(m[1]);
			} catch (e) {
				continue;
			}
			// FileDescriptorProto field 1 (name) comes first: tag 0x0a, then a one-byte length.
			if (bin.charCodeAt(0) !== 0x0a) continue;
			const name = bin.slice(2, 2 + bin.charCodeAt(1));
			if (/^[\w/.]+\.proto$/.test(name) && !out[name]?.json) out[name] = { base64: m[1] };
		}
	};

	while (queue.length && fetched < MAX_CHUNKS) {
		const batch = queue.splice(0, 24);
		fetched += batch.length;
		const found = await Promise.all(batch.map(async (u) => {
			let text;
			try {
				text = await (await fetch(u)).text();
			} catch (e) {
				return [];
			}
			scan(text);
			const next = [];
			for (const m of text.matchAll(IMPORTS)) {
				const abs = new URL(m[1], u).href;
				if (!seen.has(abs)) {
					seen.add(abs);
					next.push(abs);
				}
			}
			return next;
		}));
		queue = queue.concat(...found);
	}

	const sorted = Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
	return JSON.stringify({ chunks: fetched, truncated: queue.length > 0, files: sorted }, null, '\t');
}
