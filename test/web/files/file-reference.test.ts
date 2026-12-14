import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error: browser module without types.
import { parseFileReference } from "../../../web/files/file-reference.js";
// @ts-expect-error: browser module without types.
import { fileAncestors, fileParent, joinFilePath } from "../../../web/files/file-path.js";

test("a file reference decodes one query value without interpreting a path suffix as a line", () => {
    assert.deepEqual(
        parseFileReference("/s/56?file=docs%2F%C3%81rea%20%26%20%231%2520.md&line=23"),
        {
            sourceSessionId: 56,
            path: "docs/Área & #1%20.md",
            line: 23,
        },
    );
    assert.deepEqual(parseFileReference("/s/9?file=C%3A%5Cwork%5Cfile.txt%3A42"), {
        sourceSessionId: 9,
        path: String.raw`C:\work\file.txt:42`,
    });
});

test("a malformed, external or ambiguous link does not yield a source", () => {
    for (const href of [
        "https://example.test/s/1?file=x",
        "//example.test/s/1?file=x",
        "/s/1",
        "/s/0?file=x",
        "/s/9007199254740993?file=x",
        "/s/1?file=",
        "/s/1?file=%ff",
        "/s/1?file=x%00y",
        "/s/1?file=x&file=y",
        "/s/1?file=x#y",
        "/s/1?file=x&line=0",
        "/s/1?file=x&line=9007199254740993",
        "/s/1?file=x&line=12\n",
    ]) {
        assert.equal(parseFileReference(href), null, href);
    }
});

test("tree ancestors and child paths honor the source's path separator", () => {
    assert.deepEqual(
        fileAncestors(String.raw`C:\project\one\two\notes.md`, String.raw`C:\project`),
        [String.raw`C:\project\one`, String.raw`C:\project\one\two`],
    );
    assert.equal(fileParent(String.raw`C:\notes.md`), "C:\\");
    assert.equal(joinFilePath("C:\\", "notes.md"), String.raw`C:\notes.md`);
    assert.equal(joinFilePath("/", "notes.md"), "/notes.md");
    assert.equal(fileParent("/project/a\\b.md"), "/project");
    assert.equal(joinFilePath(fileParent("/project/docs/notes.md"), ""), "/project/docs/");
    assert.equal(joinFilePath(fileParent(String.raw`C:\project\notes.md`), ""), "C:\\project\\");
    assert.deepEqual(fileAncestors("/project-other/dir/notes.md", "/project"), []);
});
