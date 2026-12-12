import type { Page } from "./nav";

const SUMMARY_CHARS = 100;

/** A description's first sentence or line, cut to fit one row. */
const summary = (text: string | undefined) => {
  const first = (text ?? "").split(/\n|(?<=\.)\s/)[0]!.trim();
  return first.length > SUMMARY_CHARS
    ? `${first.slice(0, SUMMARY_CHARS - 1)}…`
    : first;
};

const table = (rows: [string, string][]) => {
  const width = Math.max(0, ...rows.map(([left]) => left.length));
  return rows.map(([left, right]) =>
    right === "" ? `  ${left}` : `  ${left.padEnd(width)}  ${right}`,
  );
};

/** The server in a few lines: title, URL, description and one row per tool. */
export const formatPage = (page: Page) => {
  const { snapshot } = page;
  return [
    `${snapshot.title}  ${page.url}`,
    ...(snapshot.description ? [snapshot.description] : []),
    ...(snapshot.instructions ? ["", snapshot.instructions] : []),
    "",
    snapshot.tools.length === 0
      ? "no tools"
      : `tools (${snapshot.tools.length}):`,
    ...table(
      snapshot.tools.map((tool) => [
        tool.name,
        summary(tool.description ?? tool.title),
      ]),
    ),
  ].join("\n");
};
