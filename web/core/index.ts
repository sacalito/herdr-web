// Copied verbatim from herdr-app src/core/index.ts at the 2026-12-22 send-now change (herdr-web: minimal edits marked `// herdr-web:`).
// herdr-core client: everything the UI needs from src/core.
export { createSession, isFatal, BACKOFF_MS, DIAL_TIMEOUT_MS, type SessionExtras, type SessionOptions } from "./session";
export { HcClient, HcError, FRAME, FrameReader, frame } from "./hc";
export { WorldBuilder, programOf, statusOf, spaceColor, machineOf, PALETTE } from "./world-builder";
export { runLayout, split as splitId } from "./layout";
export { AgentChat, Limiter, applySubagents, CHAT_COPY_VERSION, type ChatCopy, type ChatStore } from "./chat";
export { startAgent, registerPushDoc, unregisterPushDoc, PUSH_DOC, builtinCommands, parseSearch, parseCommands } from "./extras";
export { Transcript, toolSummary, parseLines, claudeProjectDir } from "./transcript";
export { parsePrompt } from "./prompt";
export { fromBox, inputEdit, sameInput, typable } from "./input";
export { base64Decode, base64Encode, utf8Decode, utf8Encode, Utf8Stream } from "./bytes";
export type * from "./contract";
