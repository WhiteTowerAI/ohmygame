// Files the page hands the person: a project file, or one it made (a table's CSV, a document's Markdown).

/** Saves `from` (an address, or what the page made) as a file named `name`, as the browser saves downloads. */
export function download(from: string | Blob, name: string) {
  const link = document.createElement("a");
  link.href = typeof from === "string" ? from : URL.createObjectURL(from);
  link.download = name;
  link.click();
  if (typeof from !== "string") setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}
