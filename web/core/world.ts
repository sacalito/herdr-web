// Copied verbatim from herdr-app src/core/world.ts at 5772389 (herdr-web: minimal edits marked `// herdr-web:`).
// The model the UI draws, shaped like the Herdr app's own (spaces(), agents(), panes()).
// Copied from herdr-web web/types.ts; built on the phone from herdr-core (src/core/world-builder.ts).

export type Status = "working" | "blocked" | "done" | "idle";

export type Program = {
  key: string;
  name: string;
  /** file in ~/.config/herdr-app/icons */
  icon?: string;
  /** one-color icon drawn in the text color */
  tint?: boolean;
  agent?: boolean;
};

export type Machine = {
  /** null = this computer */
  name: string | null;
  /** this computer's display name, when one was given */
  label?: string;
  connected: boolean;
};

/** A tab's split tree: rows and columns of blocks, each block one terminal. */
export type LayoutNode = {
  id: string;
  type: string;
  weight: number;
  terminal?: string;
  children?: LayoutNode[];
};

export type Tab = {
  id: string;
  name: string;
  status?: Status;
  program?: Program;
  root: LayoutNode;
};

export type Space = {
  id: string;
  name: string;
  machine: string | null;
  /** a Herdr space color: ansiN or #rrggbb */
  color: string;
  git: { repo?: string; branch?: string };
  tabs: Tab[];
};

export type Agent = {
  /** terminal address: t7 here, server-1/t7 on a machine */
  address: string;
  machine: string | null;
  space: string;
  spaceName: string;
  tab: string;
  detail: string;
  program: Program;
  status: Status;
  /** ms epoch of the last status change */
  since: number;
  /** its finished turn was looked at (herdr.seen): it can be marked unread */
  read: boolean;
};

export type Pane = {
  /** terminal address */
  id: string;
  tab: string;
  title: string;
  cwd: string;
  /** the same folder, absolute (file viewer) */
  path: string;
  program?: Program;
  status?: Status;
  /** the shared terminal's size now, when herdr-core reports it */
  size?: { cols: number; rows: number };
};

export type World = {
  machines: Machine[];
  spaces: Space[];
  agents: Agent[];
  panes: Pane[];
  /** false while the server has lost herdr-core */
  connected: boolean;
};
