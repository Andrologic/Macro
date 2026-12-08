import { expect, test } from "bun:test";
import { readResourceTable } from "./resourceTable";

test("reads quoted cells, embedded line breaks, and empty values", () => {
  expect(readResourceTable('\uFEFFsku,libelle,prix\r\nMUG-01,"Tasse, grès ""bleu""\r\n300 ml",\r\n\r\n', ",")).toEqual({
    header: ["sku", "libelle", "prix"],
    rows: [["MUG-01", 'Tasse, grès "bleu"\r\n300 ml', ""]],
    truncated: false,
  });
  expect(readResourceTable("sku;prix\nMUG-01;12,00", ";")?.rows).toEqual([["MUG-01", "12,00"]]);
  expect(readResourceTable("sku\tprix\nMUG-01\t", "\t")?.rows).toEqual([["MUG-01", ""]]);
});

test("bounds the preview and leaves malformed rows to the text view", () => {
  expect(readResourceTable("a,b\n1", ",")).toBeNull();
  expect(readResourceTable('a,b\n1,"unclosed', ",")).toBeNull();
  expect(readResourceTable(`a,b\n${"1,2\n".repeat(101)}`, ",")).toMatchObject({ rows: Array.from({ length: 100 }, () => ["1", "2"]), truncated: true });
});
