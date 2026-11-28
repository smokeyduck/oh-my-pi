import { describe, expect, test } from "bun:test";
import { encodeArchive, openArchive } from "../../src/ar";

// Synthetic names are patched at equal byte lengths in both headers, without parsing ZIP ourselves.
async function namedZip(names: string[]): Promise<Uint8Array> {
	const placeholders = names.map((name, index) => String(index).padStart(name.length, "x"));
	const bytes = Buffer.from(await encodeArchive("zip", placeholders.map(name => [name, "payload"] as const)));
	for (let index = 0; index < names.length; index++) {
		const from = Buffer.from(placeholders[index]);
		const to = Buffer.from(names[index]);
		if (from.length !== to.length) throw new Error("Fixture names must have equal encoded length");
		let cursor = 0;
		for (;;) {
			const at = bytes.indexOf(from, cursor);
			if (at === -1) break;
			to.copy(bytes, at);
			cursor = at + from.length;
		}
	}
	return bytes;
}

describe("opt-in strict ZIP paths", () => {
	test.each(["../escape", "/absolute", "C:/drive", "a\\escape", "a/../file", "a//file", "./file", "a:stream"])(
		"rejects unsafe raw path %s",
		async name => {
			const bytes = await namedZip([name]);
			await expect(openArchive({ bytes, format: "zip" }, { strictPaths: true })).rejects.toThrow("Unsafe ZIP");
		},
	);

	test.each([
		["same", "same"],
		["File", "file"],
		["dir/", "dir/"],
	])("rejects duplicate/colliding members %j", async (...names) => {
		const bytes = await namedZip(names);
		await expect(openArchive({ bytes, format: "zip" }, { strictPaths: true })).rejects.toThrow("Duplicate");
	});

	test("does not change existing default normalization and duplicate merge", async () => {
		const bytes = await namedZip(["same", "same", "/file"]);
		const reader = await openArchive({ bytes, format: "zip" });
		expect(new TextDecoder().decode((await reader.readFile("same")).bytes)).toBe("payload");
		expect(reader.getNode("file")).toBeDefined();
	});

	test("rejects a regular-file ancestor instead of merging it into a directory", async () => {
		const bytes = await namedZip(["dir", "dir/file"]);
		await expect(openArchive({ bytes, format: "zip" }, { strictPaths: true })).rejects.toThrow("conflicts");
	});

	test("rejects special files before symlink resolution and limits declarations before inflation", async () => {
		for (const mode of [0o120777, 0o020600, 0o010600]) {
			const bytes = Buffer.from(await encodeArchive("zip", [["member", "target"]]));
			const central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
			bytes.writeUInt16LE((3 << 8) | 20, central + 4);
			bytes.writeUInt32LE((mode << 16) >>> 0, central + 38);
			await expect(openArchive({ bytes, format: "zip" }, { strictPaths: true })).rejects.toThrow("special files");
		}
		const bytes = await encodeArchive("zip", [["member", "123456789"]]);
		const reader = await openArchive({ bytes, format: "zip" }, { strictPaths: true, limits: { maxMemberSize: 4 } });
		await expect(reader.readFile("member")).rejects.toThrow("too large");
	});

	test("accepts nested ordinary members", async () => {
		const bytes = await encodeArchive("zip", [
			["ChatGPT/conversations.json", "[]"],
			["Files/image.png", new Uint8Array([1, 2])],
		]);
		const reader = await openArchive({ bytes, format: "zip" }, { strictPaths: true });
		expect((await reader.readFile("Files/image.png")).bytes).toEqual(new Uint8Array([1, 2]));
	});
});
