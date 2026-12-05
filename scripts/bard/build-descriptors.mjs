// build-descriptors.mjs (claude-ext-common)
// Turns page/dump-descriptors.js's output into descriptors.json ({"<file>.proto": "<base64
// FileDescriptorProto>"}), the snapshot registry.mjs, render-protos.mjs and gen-schema.mjs read.
//
//   node scripts/bard/build-descriptors.mjs [descriptors-embedded.json] [descriptors.json]
//
// Keeps the bard API (anthropic/bard/**) and every file it references, transitively; the bundle
// carries plenty of other claude.ai APIs that have nothing to do with it.
//
// Since 2026-12 the bundle declares each file as decoder('<FileDescriptorProto JSON>', '<body>',
// [deps]). The JSON is the file's FileDescriptorProto keyed by field localName (name, package,
// syntax, service, sometimes whole messageType entries). The body adds messages and enums in a
// compact text form, read here exactly as claude.ai's own decoder reads it (2026-12-05):
//
//   body   = entry *(";" entry)
//   entry  = dots [ "=" | "%" ] Name *("|" item)
//            dots: nesting depth, the entry goes inside the last message one level up (none = top
//            level); "=" makes it an enum, "%" a map-entry message.
//   message item:
//     "^" name                       a oneof declaration
//     [N "="] name [label] [kind type] [options]
//            N: the field number, else the previous one + 1 (from 0);
//            label: "*" repeated | "?" proto3 optional (adds a synthetic "_name" oneof) |
//                   "^" k   member of oneof k (indexes the oneofs in declaration order, the
//                           synthetic ones included);
//            kind: none = string | "#" c scalar, c indexing "-dfIUiXxb---yu-sSzZ" by
//                  FieldDescriptorProto.Type | ":" message type | "=" enum type (full names);
//            options: "{" JSON FieldOptions | "@" N "=" bytes (a raw option, dropped here).
//   enum item: [N "="] NAME [options], numbered from 0 the same way.
//
// Older bundles carried base64 FileDescriptorProtos instead ({ base64 } entries); those are
// decoded as they are.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { create, fromBinary, fromJson, toBinary } from '@bufbuild/protobuf';
import {
	DescriptorProtoSchema, EnumDescriptorProtoSchema, EnumValueDescriptorProtoSchema,
	FieldDescriptorProtoSchema, FileDescriptorProtoSchema, FieldOptionsSchema, MessageOptionsSchema,
	OneofDescriptorProtoSchema,
} from '@bufbuild/protobuf/wkt';

const [inPath = new URL('descriptors-embedded.json', import.meta.url), outPath = new URL('descriptors.json', import.meta.url)] = process.argv.slice(2);

const ENTRY = /^(\.*)([=%]?)(\w+)$/;
const FIELD = /^(?:(\d+)=)?(\w+)([*?]|\^\d+)?(?:([:=#])([\w.]+))?([{@].*)?$/;
const VALUE = /^(?:(-?\d+)=)?(\w+)([{@].*)?$/;
const SCALAR_CODES = '-dfIUiXxb---yu-sSzZ';
const TYPE_MESSAGE = 11, TYPE_ENUM = 14, TYPE_STRING = 9;
const LABEL_OPTIONAL = 1, LABEL_REPEATED = 3;

function match(re, text, file) {
	const m = re.exec(text);
	if (!m) throw new Error(`${file}: cannot read "${text}"`);
	return m;
}

function readMessage(name, items, file) {
	const msg = create(DescriptorProtoSchema, { name });
	let number = 0;
	for (const item of items) {
		if (item[0] === '^') {
			msg.oneofDecl.push(create(OneofDescriptorProtoSchema, { name: item.slice(1) }));
			continue;
		}
		const [, num, fieldName = '', label, kind, type = '', options] = match(FIELD, item, file);
		number = num ? Number(num) : number + 1;
		const field = create(FieldDescriptorProtoSchema, {
			name: fieldName,
			number,
			label: label === '*' ? LABEL_REPEATED : LABEL_OPTIONAL,
		});
		if (kind === undefined) field.type = TYPE_STRING;
		else if (kind === '#') {
			field.type = SCALAR_CODES.indexOf(type);
			if (field.type <= 0) throw new Error(`${file}: unknown scalar code "${type}" in "${item}"`);
		} else {
			field.type = kind === ':' ? TYPE_MESSAGE : TYPE_ENUM;
			field.typeName = type;
		}
		if (label === '?') {
			field.oneofIndex = msg.oneofDecl.length;
			field.proto3Optional = true;
			msg.oneofDecl.push(create(OneofDescriptorProtoSchema, { name: `_${fieldName}` }));
		} else if (label?.[0] === '^') {
			field.oneofIndex = Number(label.slice(1));
		}
		if (options?.[0] === '{') field.options = fromJson(FieldOptionsSchema, JSON.parse(options), { ignoreUnknownFields: true });
		msg.field.push(field);
	}
	return msg;
}

function readEnum(name, items, file) {
	const en = create(EnumDescriptorProtoSchema, { name });
	let number = -1;
	for (const item of items) {
		const [, num, valueName] = match(VALUE, item, file);
		number = num ? Number(num) : number + 1;
		en.value.push(create(EnumValueDescriptorProtoSchema, { name: valueName, number }));
	}
	return en;
}

function readEmbedded({ json, body }, file) {
	const proto = fromJson(FileDescriptorProtoSchema, JSON.parse(json), { ignoreUnknownFields: true });
	// parents[d] is where an entry with d leading dots goes: the file, then the last message at
	// each depth.
	const parents = [proto];
	for (const entry of body ? body.split(';') : []) {
		const [head, ...items] = entry.split('|');
		const [, dots, kind, name] = match(ENTRY, head, file);
		const parent = parents[dots.length];
		if (!parent) throw new Error(`${file}: "${head}" is nested deeper than any message before it`);
		if (kind === '=') {
			parent.enumType.push(readEnum(name, items, file));
			continue;
		}
		const msg = readMessage(name, items, file);
		if (kind === '%') msg.options = create(MessageOptionsSchema, { mapEntry: true });
		(parent === proto ? proto.messageType : parent.nestedType).push(msg);
		parents[dots.length + 1] = msg;
		parents.length = dots.length + 2;
	}
	return proto;
}

// Every type a file defines, as ".pkg.Outer.Inner", and every type it refers to.
function definedTypes(p) {
	const out = [];
	const walk = (msgs, enums, prefix) => {
		for (const e of enums) out.push(`${prefix}.${e.name}`);
		for (const m of msgs) {
			out.push(`${prefix}.${m.name}`);
			walk(m.nestedType, m.enumType, `${prefix}.${m.name}`);
		}
	};
	walk(p.messageType, p.enumType, p.package ? '.' + p.package : '');
	return out;
}

function referencedTypes(p) {
	const refs = new Set();
	const walk = (msgs) => {
		for (const m of msgs) {
			for (const f of m.field) if (f.typeName) refs.add(f.typeName);
			walk(m.nestedType);
		}
	};
	walk(p.messageType);
	for (const s of p.service) for (const r of s.method) refs.add(r.inputType).add(r.outputType);
	return refs;
}

let raw = JSON.parse(fs.readFileSync(inPath, 'utf8'));
if (typeof raw === 'string') raw = JSON.parse(raw); // evaluate_script's filePath output wraps it once more
const entries = raw.files ?? raw;
if (raw.truncated) console.warn(`warning: the crawl stopped at ${raw.chunks} chunks; some files may be missing`);

const protos = {};
for (const [name, entry] of Object.entries(entries)) {
	protos[name] = entry.base64
		? fromBinary(FileDescriptorProtoSchema, Buffer.from(entry.base64, 'base64'))
		: readEmbedded(entry, name);
}

// The bard files, then whatever they reference.
const owner = new Map();
for (const [name, p] of Object.entries(protos)) for (const t of definedTypes(p)) owner.set(t, name);
const keep = new Set();
const unresolved = new Set();
const queue = Object.keys(protos).filter(n => n.startsWith('anthropic/bard/'));
while (queue.length) {
	const name = queue.pop();
	if (keep.has(name)) continue;
	keep.add(name);
	for (const t of referencedTypes(protos[name])) {
		const file = owner.get(t);
		if (file) queue.push(file);
		else if (!t.startsWith('.google.protobuf.')) unresolved.add(`${t} (in ${name})`);
	}
}

const out = {};
for (const name of [...keep].sort()) out[name] = Buffer.from(toBinary(FileDescriptorProtoSchema, protos[name])).toString('base64');
fs.writeFileSync(outPath, JSON.stringify(out, null, '\t') + '\n');
console.log(`${keep.size} of ${Object.keys(protos).length} files written to ${outPath instanceof URL ? fileURLToPath(outPath) : outPath}`);
if (unresolved.size) console.log('Unresolved types (load more of the app and re-dump):\n  ' + [...unresolved].join('\n  '));
