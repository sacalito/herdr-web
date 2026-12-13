// Ported from herdr-app src/ui/chat/context.ts at 5772389 (same API).
// What every piece of one chat may need: the session, the agent's address and its machine, and the key
// (host + address) its per-agent state is kept under. herdr-web has one core session per tab, so the
// profile id is always WEB_PROFILE_ID ("web").
import { createContext, useContext } from "react";
import type { ChatFeed, HerdrSession } from "../core/contract";
import { WEB_PROFILE_ID, chatKey, type ChatKey } from "./key";

export type ChatCtx = { session: HerdrSession; feed: ChatFeed; address: string; key: ChatKey; machine: string | null; /** the agent's folder, absolute */ folder?: string };
export const ChatContext = createContext<ChatCtx | null>(null);
export const useChat = () => useContext(ChatContext);

/** A terminal address's machine: the part before the slash (none = the host itself). */
export const machineOf = (address: string) => (address.includes("/") ? address.split("/")[0]! : null);

/** The profile (host) a session belongs to. herdr-web: always WEB_PROFILE_ID. */
export function useProfileIdOf(_session: HerdrSession | null | undefined): string {
  return WEB_PROFILE_ID;
}

/** The key one agent's chat state is kept under: its host and its address. */
export function useChatKey(_session: HerdrSession | null | undefined, address: string): ChatKey {
  return chatKey(WEB_PROFILE_ID, address);
}
