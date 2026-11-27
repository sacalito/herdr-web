// The name this server shows (.env HERDR_WEB_NAME, sent in /api/me; default "herdr-web"): page title, logo text, messages.
export let NAME = "herdr-web";

export function setName(name: string | undefined) {
  if (name) NAME = name;
  document.title = NAME;
  document.querySelector('meta[name="apple-mobile-web-app-title"]')?.setAttribute("content", NAME);
}
