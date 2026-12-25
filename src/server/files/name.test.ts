import { expect, test } from "vitest";
import { cleanFileName, contentDisposition, FILE_NAME_MAX } from "./name.js";

test.each([
  ["empty-day.png", "empty-day.png"],
  ["../../etc/passwd", "passwd"],
  ["C:\\Users\\sam\\shot.png", "shot.png"],
  ["a\r\nSet-Cookie: x=1.png", "aSet-Cookie: x=1.png"],
  // reads as "invoiceexe.pdf" with the override left in
  ["invoice\u202efdp.exe", "invoicefdp.exe"],
  ["a\u2028b\u0000c.txt", "abc.txt"],
  ["\ud800.txt", ".txt"],
  ["報告書 👩‍💻.pdf", "報告書 👩‍💻.pdf"],
  ["", "file"],
  ["..", "file"],
  ["photos/", "file"],
])("%j is kept as %j", (sent, kept) => {
  expect(cleanFileName(sent)).toBe(kept);
});

test("a name over the limit keeps its extension", () => {
  const name = cleanFileName(`${"é".repeat(500)}.docx`);
  expect([...name]).toHaveLength(FILE_NAME_MAX);
  expect(name.endsWith("é.docx")).toBe(true);
});

test("a name can't leave its place in the header, and reads back whole", () => {
  const name = `a"; filename=evil.html; x="報告 (1)'*%41\\.png`;
  const header = contentDisposition("attachment", name);
  expect(header).toMatch(/^[\x20-\x7e]+$/);
  expect(header).toMatch(
    /^attachment; filename="[^"\\%]*"; filename\*=UTF-8''[A-Za-z0-9%._~!-]+$/,
  );
  expect(decodeURIComponent(header.split("''")[1] ?? "")).toBe(name);
});
