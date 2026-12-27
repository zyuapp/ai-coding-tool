/** A Git repository to clone: the address Git is handed, and the folder name it goes by. */
export type Repository = { url: string; name: string; host: string };

const NOT_A_REPOSITORY = "Name the repository as owner/name on GitHub, or by its https:// or ssh address.";
const HOST = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i;
const USER = /^[a-z0-9_][a-z0-9_.-]*$/i;
/** A path of plain segments, none of which Git or a shell on the other end could read as anything else. */
const REPOSITORY_PATH = /^~?[a-z0-9_.-]+(?:\/[a-z0-9_.~+-]+)*$/i;

/**
 * Reads what a caller named as a repository into the one address Git may be given. Only https and ssh
 * pass, so nothing here can name a local path, a transport helper or an option, and an address carrying
 * a password or token is refused rather than kept in the clone's own config.
 */
export function parseRepository(text: string): Repository | { error: string } {
  const named = text.trim();
  if (/^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i.test(named)) return repository(`https://github.com/${named}`, "github.com", named);
  const scp = /^([^@:/\s]+)@([^:/\s]+):([^\s]+)$/.exec(named);
  if (scp) {
    const [, user, host, path] = scp as unknown as [string, string, string, string];
    return USER.test(user) ? repository(named, host, path) : { error: NOT_A_REPOSITORY };
  }
  let url: URL;
  try {
    url = new URL(named);
  } catch {
    return { error: NOT_A_REPOSITORY };
  }
  if (url.protocol !== "https:" && url.protocol !== "ssh:") return { error: NOT_A_REPOSITORY };
  if (url.password || (url.username && url.protocol === "https:")) {
    return { error: "Leave the password or token out of the address. The computer that clones it signs in with its own Git credentials." };
  }
  if (url.search || url.hash || (url.username && !USER.test(url.username))) return { error: NOT_A_REPOSITORY };
  const path = url.pathname.replace(/^\/+|\/+$/g, "");
  const user = url.username ? `${url.username}@` : "";
  return repository(`${url.protocol}//${user}${url.host}/${path}`, url.hostname, path);
}

function repository(url: string, host: string, path: string): Repository | { error: string } {
  const trimmed = path.replace(/^\/+|\/+$/g, "");
  const name = trimmed.slice(trimmed.lastIndexOf("/") + 1).replace(/\.git$/i, "");
  if (!HOST.test(host) || !REPOSITORY_PATH.test(trimmed) || !name || trimmed.split("/").some((part) => part === "." || part === "..") || /^\.+$/.test(name)) return { error: NOT_A_REPOSITORY };
  return { url, name, host };
}
